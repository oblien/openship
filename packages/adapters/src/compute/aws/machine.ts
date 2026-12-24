import {
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStackEventsCommand,
  DescribeStacksCommand,
  UpdateStackCommand,
  type Stack,
} from "@aws-sdk/client-cloudformation";
import {
  DescribeInstanceTypeOfferingsCommand,
  DescribeInstanceTypesCommand,
  DescribeInstancesCommand,
  EC2Client,
  EC2ServiceException,
  StartInstancesCommand,
  StopInstancesCommand,
  GetConsoleOutputCommand,
} from "@aws-sdk/client-ec2";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { awsAccountAccess, type AwsAccountOptions } from "./account";
import { AppError } from "@repo/core";
import { collectMachineSizes } from "../machine-sizes";
import { awsMachineEstimate, awsPublicMachineSizes, priceAwsMachineSizes } from "./public-catalog";
import { awsMachineTemplate } from "./template";
import {
  hostKeyFromBoot,
  machineName,
  machinePower,
  type MachineObservation,
  type MachineProvider,
  type MachineRequest,
} from "../machine";

const stackPolicy = JSON.stringify({
  Statement: [
    { Effect: "Allow", Principal: "*", Action: "Update:*", Resource: "*" },
    {
      Effect: "Deny",
      Principal: "*",
      Action: ["Update:Replace", "Update:Delete"],
      Resource: "LogicalResourceId/Machine",
    },
  ],
});
const imageParameter =
  "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id";

async function machineZone(ec2: EC2Client, region: string, size: string): Promise<string> {
  let token: string | undefined;
  do {
    const page = await ec2.send(
      new DescribeInstanceTypeOfferingsCommand({
        LocationType: "availability-zone",
        Filters: [{ Name: "instance-type", Values: [size] }],
        NextToken: token,
      }),
    );
    const zone = page.InstanceTypeOfferings?.map((offer) => offer.Location).find(
      (location) => location?.startsWith(region) && /^[a-z]$/.test(location.slice(region.length)),
    );
    if (zone) return zone;
    token = page.NextToken;
  } while (token);
  throw new AppError(
    `AWS does not offer ${size} in a standard availability zone in ${region}. Choose another size or region.`,
    409,
    "COMPUTE_SIZE_UNAVAILABLE",
  );
}

async function createFailure(client: CloudFormationClient, stackId: string): Promise<string> {
  // Provider messages may include IDs, credentials or request payloads. Only return known causes.
  const fallback =
    "AWS could not create this stack. Open the CloudFormation events to see the failed resource.";
  try {
    const events = await client.send(new DescribeStackEventsCommand({ StackName: stackId }));
    const failed = events.StackEvents?.find(
      (event) =>
        event.ResourceStatus === "CREATE_FAILED" &&
        event.ResourceType !== "AWS::CloudFormation::Stack" &&
        !/cancel(?:l)?ed/i.test(event.ResourceStatusReason ?? ""),
    );
    const reason = failed?.ResourceStatusReason ?? "";
    if (
      /not supported.*availability zone|availability zone.*(?:not supported|not available)/is.test(
        reason,
      )
    )
      return "AWS does not offer this machine size in the selected availability zone. Create a new VM to select a compatible zone.";
    if (/InsufficientInstanceCapacity|insufficient.*capacity/i.test(reason))
      return "AWS has insufficient capacity for this machine. Try another size or region.";
    if (
      /limit exceeded|quota|AddressLimitExceeded|VpcLimitExceeded|VcpuLimitExceeded/i.test(reason)
    )
      return "An AWS quota prevented creation. Check the failed resource in CloudFormation and its regional service quota.";
    if (/not authorized|access denied|AccessDenied|UnauthorizedOperation/i.test(reason))
      return "AWS denied a provisioning action. Check the failed event and update the deployment role’s permissions.";
  } catch {
    // diagnostics-ignore: Stack failure is terminal even when the role cannot read its events.
  }
  return fallback;
}

export function awsMachineProvider(options: AwsAccountOptions): MachineProvider {
  const { account, config, verify } = awsAccountAccess(options);
  async function readPlacement<T>(read: (ec2: EC2Client) => Promise<T>) {
    const ec2 = new EC2Client(config);
    try {
      return await read(ec2);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (
        error instanceof Error &&
        (error.name === "UnauthorizedOperation" ||
          (error instanceof EC2ServiceException &&
            ["AccessDenied", "AccessDeniedException"].includes(error.name)))
      )
        throw new AppError(
          "This AWS connection needs EC2 placement access (ec2:DescribeInstanceTypeOfferings).",
          403,
          "COMPUTE_ZONE_ACCESS",
        );
      if (
        error instanceof Error &&
        [
          "AccessDenied",
          "AccessDeniedException",
          "ExpiredToken",
          "InvalidClientTokenId",
          "CredentialsProviderError",
          "SignatureDoesNotMatch",
        ].includes(error.name)
      )
        throw new AppError(
          "AWS rejected the connection credentials. Re-check this account in Integrations before creating the VM.",
          403,
          "COMPUTE_AUTH",
        );
      throw new AppError(
        "AWS could not check availability for this machine size. Try again.",
        503,
        "COMPUTE_PLACEMENT_UNAVAILABLE",
      );
    } finally {
      ec2.destroy();
    }
  }
  const selectAvailabilityZone = (size: string) =>
    readPlacement((ec2) => machineZone(ec2, options.region, size));
  async function getStack(client: CloudFormationClient, id: string, bound: string | null) {
    try {
      const stack = (await client.send(new DescribeStacksCommand({ StackName: machineName(id) })))
        .Stacks?.[0];
      if (!stack) return;
      if (!stack.Tags?.some((t) => t.Key === "openship:destination" && t.Value === id))
        throw new AppError(
          "This AWS stack is owned by another destination.",
          409,
          "COMPUTE_OWNERSHIP",
        );
      if (!stack.StackId || (bound && stack.StackId !== bound))
        throw new AppError("AWS stack identity has changed.", 409, "COMPUTE_OWNERSHIP");
      return { ...stack, StackId: stack.StackId };
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ValidationError" &&
        /does not exist/i.test(error.message)
      )
        return;
      throw error;
    }
  }
  const output = (stack: Stack, key: string) =>
    stack.Outputs?.find((item) => item.OutputKey === key)?.OutputValue;
  async function readMachine(id: string, bound: string) {
    const stacks = new CloudFormationClient(config);
    const ec2 = new EC2Client(config);
    try {
      const stack = await getStack(stacks, id, bound);
      if (!stack || stack.StackStatus === "DELETE_COMPLETE") return null;
      const instanceId = output(stack, "Instance");
      if (!instanceId)
        throw new AppError(
          "AWS has not returned the stack’s instance ID.",
          409,
          "COMPUTE_INVENTORY",
        );
      const result = await ec2.send(
        new DescribeInstancesCommand({
          Filters: [{ Name: "instance-id", Values: [instanceId] }],
        }),
      );
      const vm = result.Reservations?.flatMap((r) => r.Instances ?? []).find(
        (v) => v.InstanceId === instanceId,
      );
      if (!vm || vm.State?.Name === "terminated") return null;
      return {
        id: instanceId,
        size: vm.InstanceType,
        state: vm.State?.Name,
        consoleUrl: `https://console.aws.amazon.com/ec2/home?region=${encodeURIComponent(options.region)}#InstanceDetails:instanceId=${encodeURIComponent(instanceId)}`,
      };
    } finally {
      ec2.destroy();
      stacks.destroy();
    }
  }
  return {
    account,
    async verify() {
      await verify();
      await readPlacement((ec2) =>
        ec2.send(new DescribeInstanceTypeOfferingsCommand({ MaxResults: 5 })),
      );
    },
    selectAvailabilityZone,
    estimate: awsMachineEstimate,
    async sizes() {
      const client = new EC2Client(config);
      try {
        const sizes = await collectMachineSizes(async (cursor) => {
          const page = await client.send(
            new DescribeInstanceTypesCommand({
              Filters: [
                { Name: "processor-info.supported-architecture", Values: ["x86_64"] },
                { Name: "hypervisor", Values: ["nitro"] },
                { Name: "bare-metal", Values: ["false"] },
                { Name: "current-generation", Values: ["true"] },
                { Name: "supported-usage-class", Values: ["on-demand"] },
              ],
              MaxResults: 100,
              NextToken: cursor,
            }),
          );
          return {
            next: page.NextToken,
            sizes: (page.InstanceTypes ?? []).flatMap((type) => {
              const vcpus = type.VCpuInfo?.DefaultVCpus;
              const mib = type.MemoryInfo?.SizeInMiB;
              return type.InstanceType && vcpus && mib
                ? [{ id: type.InstanceType, vcpus, memoryGiB: mib / 1024 }]
                : [];
            }),
          };
        });
        return priceAwsMachineSizes(options.region, sizes);
      } catch (error) {
        if (error instanceof Error && error.name === "UnauthorizedOperation")
          return collectMachineSizes(async () => ({
            sizes: await awsPublicMachineSizes(options.region),
          }));
        throw error;
      } finally {
        client.destroy();
      }
    },
    readMachine,
    reconcilePower: machinePower("aws", readMachine, async (instanceId, action) => {
      const client = new EC2Client(config);
      try {
        const input = { InstanceIds: [instanceId] };
        if (action === "stop") await client.send(new StopInstancesCommand(input));
        else await client.send(new StartInstancesCommand(input));
      } catch (error) {
        if (
          error instanceof Error &&
          ["UnauthorizedOperation", "AccessDenied", "AccessDeniedException"].includes(error.name)
        )
          throw new AppError(
            "The AWS role needs permission to start and stop OpenShip-managed instances. Update the role in the cloud account settings, then retry.",
            403,
            "COMPUTE_POWER_ACCESS",
          );
        throw error;
      } finally {
        client.destroy();
      }
    }),
    inventory: (query) => awsMachineInventory(config, query),
    async ensure(request: MachineRequest): Promise<MachineObservation> {
      const client = new CloudFormationClient(config);
      try {
        const name = machineName(request.id);
        const stack = await getStack(client, request.id, request.resourceId);
        const tags = [
          { Key: "openship:destination", Value: request.id },
          { Key: "openship:revision", Value: String(request.revision) },
        ];
        const requestToken = name + "-" + request.revision;
        if (!stack) {
          if (request.resourceId && !request.existingHostKey)
            return { state: "pending", resourceId: request.resourceId };
          if (request.resourceId)
            throw new AppError(
              "The bound AWS stack was removed outside OpenShip.",
              409,
              "COMPUTE_RESOURCE_MISSING",
            );
          // Jobs accepted before placement was persisted still use the same lookup.
          const zone =
            request.spec.availabilityZone ?? (await selectAvailabilityZone(request.spec.size));
          const ssm = new SSMClient(config);
          let image: string | undefined;
          try {
            image = (await ssm.send(new GetParameterCommand({ Name: imageParameter }))).Parameter
              ?.Value;
          } finally {
            ssm.destroy();
          }
          if (!image || !/^ami-[0-9a-f]+$/.test(image))
            throw new AppError(
              "Ubuntu is unavailable in this AWS region. Choose another region.",
              409,
              "COMPUTE_IMAGE_UNAVAILABLE",
            );
          const created = await client.send(
            new CreateStackCommand({
              StackName: name,
              ClientRequestToken: requestToken,
              StackPolicyBody: stackPolicy,
              TemplateBody: JSON.stringify(awsMachineTemplate(request, image, zone)),
              Tags: tags,
            }),
          );
          return { state: "pending", resourceId: created.StackId };
        }
        if (stack.StackStatus?.startsWith("ROLLBACK_") || stack.StackStatus === "CREATE_FAILED")
          return {
            state: stack.StackStatus === "ROLLBACK_IN_PROGRESS" ? "pending" : "failed",
            step: ["ROLLBACK_COMPLETE", "ROLLBACK_IN_PROGRESS"].includes(stack.StackStatus)
              ? "rolling_back"
              : "cleanup_required",
            resourceId: stack.StackId,
            error: await createFailure(client, stack.StackId),
          };
        if (stack.StackStatus === "CREATE_IN_PROGRESS") {
          // Events only refine progress. An unavailable event feed must not fail the stack.
          const events = await client
            .send(new DescribeStackEventsCommand({ StackName: stack.StackId }))
            .catch(() => {
              // diagnostics-ignore: CloudFormation may deny optional events while allowing status reads.
              return undefined;
            });
          const machine = events?.StackEvents?.find(
            (event) => event.LogicalResourceId === "Machine",
          );
          const step =
            machine?.ResourceStatus === "CREATE_COMPLETE"
              ? "booting"
              : machine
                ? "allocating"
                : undefined;
          return { state: "pending", resourceId: stack.StackId, step };
        }
        if (stack.StackStatus?.endsWith("_IN_PROGRESS"))
          return { state: "pending", resourceId: stack.StackId };
        if (
          !["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
            stack.StackStatus ?? "",
          )
        )
          throw new AppError(
            `AWS stack is ${stack.StackStatus}. Review its CloudFormation events.`,
            409,
            "COMPUTE_PROVIDER_FAILED",
          );
        const image = output(stack, "Image");
        if (!image) throw new Error("AWS stack has no recorded machine image.");
        if (
          !stack.Tags?.some(
            (t) => t.Key === "openship:revision" && t.Value === String(request.revision),
          )
        ) {
          if (stack.StackStatus === "UPDATE_ROLLBACK_COMPLETE") {
            const events = await client.send(
              new DescribeStackEventsCommand({ StackName: stack.StackId }),
            );
            if (events.StackEvents?.some((event) => event.ClientRequestToken === requestToken))
              throw new AppError(
                "AWS rolled back this change. Review the stack events before retrying.",
                409,
                "COMPUTE_PROVIDER_FAILED",
              );
          }
          await client.send(
            new UpdateStackCommand({
              StackName: stack.StackId,
              ClientRequestToken: requestToken,
              Tags: tags,
              TemplateBody: JSON.stringify(
                awsMachineTemplate(request, image, output(stack, "AvailabilityZone")),
              ),
            }),
          );
          return { state: "pending", resourceId: stack.StackId };
        }
        if (
          stack.StackStatus === "UPDATE_ROLLBACK_COMPLETE" ||
          output(stack, "Size") !== request.spec.size
        )
          throw new AppError(
            "AWS did not apply the requested machine configuration. Review the stack events.",
            409,
            "COMPUTE_PROVIDER_FAILED",
          );
        const address = output(stack, "Address");
        if (request.existingHostKey && address)
          return {
            state: "ready",
            resourceId: stack.StackId,
            ip: address,
            hostKey: request.existingHostKey,
          };
        const ec2 = new EC2Client(config);
        try {
          const boot = await ec2.send(
            new GetConsoleOutputCommand({ InstanceId: output(stack, "Instance"), Latest: true }),
          );
          const hostKey = hostKeyFromBoot(Buffer.from(boot.Output ?? "", "base64").toString());
          const ip = output(stack, "Address");
          return hostKey && ip
            ? { state: "ready", resourceId: stack.StackId, ip, hostKey }
            : { state: "pending", step: "booting", resourceId: stack.StackId };
        } finally {
          ec2.destroy();
        }
      } finally {
        client.destroy();
      }
    },
    async remove(request) {
      const client = new CloudFormationClient(config);
      try {
        const stack = await getStack(client, request.id, request.resourceId);
        if (!stack || stack.StackStatus === "DELETE_COMPLETE") return { state: "deleted" };
        if (!stack.StackStatus?.endsWith("_IN_PROGRESS"))
          await client.send(
            new DeleteStackCommand({
              StackName: stack.StackId,
              ClientRequestToken: machineName(request.id) + "-delete-" + request.revision,
            }),
          );
        return { state: "pending", resourceId: stack.StackId };
      } finally {
        client.destroy();
      }
    },
  };
}

export async function awsMachineInventory(
  config: ReturnType<typeof awsAccountAccess>["config"],
  { machineId, cursor }: Parameters<MachineProvider["inventory"]>[0],
  request?: { abortSignal: AbortSignal },
  onDemand?: Set<string>,
) {
  const client = new EC2Client(config);
  try {
    const page = await client.send(
      new DescribeInstancesCommand({
        Filters: [
          {
            Name: "instance-state-name",
            Values: ["pending", "running", "stopping", "stopped"],
          },
          ...(machineId ? [{ Name: "instance-id", Values: [machineId] }] : []),
        ],
        MaxResults: 50,
        NextToken: cursor,
      }),
      request,
    );
    const machines = (page.Reservations ?? []).flatMap((reservation) =>
      (reservation.Instances ?? []).flatMap((vm) => {
        if (
          !vm.InstanceId ||
          vm.Platform?.toLowerCase() === "windows" ||
          vm.Architecture?.endsWith("_mac") ||
          vm.Tags?.some((t) => t.Key === "openship:destination")
        )
          return [];
        if (
          vm.State?.Name === "running" &&
          !vm.InstanceLifecycle &&
          (!vm.Placement?.Tenancy || vm.Placement.Tenancy === "default") &&
          vm.PlatformDetails === "Linux/UNIX"
        )
          onDemand?.add(vm.InstanceId);
        return [
          {
            id: vm.InstanceId,
            name: vm.Tags?.find((t) => t.Key === "Name")?.Value || vm.InstanceId,
            region: config.region,
            size: vm.InstanceType,
            sshHost: vm.PublicIpAddress ?? vm.PrivateIpAddress,
          },
        ];
      }),
    );
    return { machines, nextCursor: page.NextToken };
  } catch (error) {
    if (error instanceof Error && error.name === "UnauthorizedOperation") {
      throw new AppError(
        "The deployment role needs ec2:DescribeInstances. Rerun the OpenShip AWS CloudShell setup or update the role’s read permissions.",
        403,
        "COMPUTE_INVENTORY_ACCESS",
      );
    }
    throw error;
  } finally {
    client.destroy();
  }
}
