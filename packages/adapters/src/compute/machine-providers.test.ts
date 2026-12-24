import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  STSClient,
  type AssumeRoleCommand,
  type AssumeRoleCommandOutput,
} from "@aws-sdk/client-sts";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import {
  EC2Client,
  type DescribeInstanceTypeOfferingsCommand,
  type DescribeInstanceTypeOfferingsCommandOutput,
  type DescribeInstanceTypesCommand,
  type DescribeInstanceTypesCommandOutput,
  type DescribeInstancesCommand,
  type DescribeInstancesCommandOutput,
} from "@aws-sdk/client-ec2";
import { collectMachineSizes } from "./machine-sizes";
import { awsAccountAccess } from "./aws/account";
import { awsMachineProvider } from "./aws/machine";
import { awsMachineTemplate } from "./aws/template";
import { azureMachineProvider } from "./azure/machine";
import { machineBootstrap, type MachineRequest } from "./machine";

afterEach(() => vi.restoreAllMocks());
const id = "d4311e09-2a03-400b-9c33-e53e8ef19012";
const roleArn = "arn:aws:iam::123456789012:role/OpenShip";
const externalId = "openship-" + "a".repeat(64);
const request: MachineRequest = {
  id,
  revision: 2,
  resourceId: null,
  spec: { region: "us-east-1", size: "t3.medium", diskGiB: 30, managementIp: "9.9.9.9" },
  publicKey: "ssh-rsa YWJj openship",
};

it("preserves original VM boot data when a request predates SSH-only provisioning", () => {
  const original = machineBootstrap(request);
  // Existing Azure VMs have immutable custom data, and EC2 can restart on a user-data change.
  expect(createHash("sha256").update(original).digest("hex")).toBe(
    "ecc56f996e045291cb78c64edefc48a24860233c5fdcf7c38b113a09f54d0e58",
  );
});

it("allows routes to finish during SSH-only EC2 boot and orders them before legacy package installation", () => {
  const sshOnly = awsMachineTemplate(
    { ...request, spec: { ...request.spec, bootstrap: "ssh-only" } }, "ami-1234",
  ).Resources;
  expect(sshOnly.Machine.DependsOn).toEqual(["AddressAttachment"]);
  expect(sshOnly.AddressAttachment.Properties.AllocationId).toEqual({ "Fn::GetAtt": ["Address", "AllocationId"] });
  expect(sshOnly.Address.DependsOn).toBe("Attachment");
  const legacy = awsMachineTemplate(request, "ami-1234").Resources;
  expect(legacy.Machine.DependsOn).toEqual(["DefaultRoute", "SubnetRoutes", "AddressAttachment"]);
});

it("combines size pages, sorts by resources, and rejects a repeated continuation", async () => {
  const small = { id: "small", vcpus: 2, memoryGiB: 4 };
  const large = { id: "large", vcpus: 4, memoryGiB: 8 };
  const read = vi.fn(async (cursor?: string) =>
    cursor ? { sizes: [small, large] } : { sizes: [large], next: "page-two" },
  );
  await expect(collectMachineSizes(read)).resolves.toEqual([small, large]);
  expect(read.mock.calls).toEqual([[undefined], ["page-two"]]);
  const repeated = vi.fn(async () => ({ sizes: [large], next: "page-two" }));
  await expect(collectMachineSizes(repeated)).rejects.toThrow("continuation");
  expect(repeated).toHaveBeenCalledTimes(2);
});

it("loads a regional AWS catalog for older roles without sending account credentials to the catalog", async () => {
  const api = awsMachineProvider({ roleArn, region: "eu-west-1", externalId });
  const ec2 = vi.spyOn(EC2Client.prototype, "send");
  const denied = Object.assign(new Error(), { name: "UnauthorizedOperation" });
  ec2.mockRejectedValue(denied);
  const location = "EU (Ireland)";
  const product = { "Physical Processor": "AMD EPYC", vCPU: "4", Memory: "32 GiB" };
  const row = (id: string, processor = "AMD EPYC") => ({
    ...product,
    "Instance Type": id,
    "Physical Processor": processor,
  });
  const http = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    expect(options?.credentials).toBe("omit");
    expect(options?.headers).toBeUndefined();
    if (String(url) === "https://b0.p.awsstatic.com/locations/1.0/aws/current/locations.json")
      return Response.json({ [location]: { code: "eu-west-1", type: "AWS Region" } });
    expect(decodeURIComponent(String(url))).toContain(
      "https://calculator.aws/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-calc/EU (Ireland)/",
    );
    return Response.json({
      regions: {
        [location]: {
          one: { ...row("r7a.xlarge"), Unit: "Hrs", price: "0.07988" },
          two: { ...row("r7a.xlarge"), Unit: "Hrs", price: "0.079880" },
          otherUnit: { ...row("r7a.xlarge"), Unit: "Month", price: "8" },
          unknown: row("c7a.large"),
          ambiguous: { ...row("m7a.large"), Unit: "Hrs", price: "1" },
          conflicting: { ...row("m7a.large"), Unit: "Hrs", price: "2" },
          arm: row("r7g.xlarge", "AWS Graviton3"),
          xen: row("m4.xlarge"),
          metal: row("m7i.metal-24xl"),
          invalid: { ...row("r7a.large"), Memory: "unknown" },
        },
      },
    });
  });
  await expect(api.sizes("eu-west-1")).resolves.toEqual([
    { id: "c7a.large", vcpus: 4, memoryGiB: 32 },
    { id: "m7a.large", vcpus: 4, memoryGiB: 32 },
    { id: "r7a.xlarge", vcpus: 4, memoryGiB: 32, hourlyPriceUsd: 0.07988 },
  ]);
  expect(http).toHaveBeenCalledTimes(2);
  http.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(api.sizes("eu-west-1")).rejects.toMatchObject({ code: "COMPUTE_SIZE_CATALOG" });
  const expired = Object.assign(new Error(), { name: "ExpiredToken" });
  ec2.mockRejectedValueOnce(expired);
  await expect(api.sizes("eu-west-1")).rejects.toBe(expired);
  expect(http).toHaveBeenCalledTimes(3);
});

it("joins one regional price catalog to all EC2 pages and preserves hardware when rates are unavailable", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  const instance = (id: "t3.small" | "r7a.medium") => ({
    InstanceType: id,
    VCpuInfo: { DefaultVCpus: 2 },
    MemoryInfo: { SizeInMiB: 2048 },
  });
  const ec2: {
    send(command: DescribeInstanceTypesCommand): Promise<DescribeInstanceTypesCommandOutput>;
  } = EC2Client.prototype;
  vi.spyOn(ec2, "send")
    .mockResolvedValueOnce({
      $metadata: {},
      InstanceTypes: [instance("t3.small")],
      NextToken: "next",
    })
    .mockResolvedValueOnce({ $metadata: {}, InstanceTypes: [instance("r7a.medium")] })
    .mockResolvedValueOnce({ $metadata: {}, InstanceTypes: [instance("t3.small")] });
  const location = "US East (N. Virginia)";
  const http = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ [location]: { type: "AWS Region", code: "us-east-1" } }))
    .mockResolvedValueOnce(
      Response.json({
        regions: {
          [location]: {
            small: { "Instance Type": "t3.small", Unit: "Hrs", price: "0.0208" },
            other: { "Instance Type": "t3.large", Unit: "Hrs", price: "0.0832" },
          },
        },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const size = { vcpus: 2, memoryGiB: 2 };
  await expect(api.sizes("us-east-1")).resolves.toEqual([
    { ...size, id: "r7a.medium" },
    { ...size, id: "t3.small", hourlyPriceUsd: 0.0208 },
  ]);
  expect(http).toHaveBeenCalledTimes(2);
  await expect(api.sizes("us-east-1")).resolves.toEqual([{ ...size, id: "t3.small" }]);
});

it("refuses a shared controller role that can assume with another valid tenant ID", async () => {
  const options = { roleArn, region: "us-east-1", externalId };
  const credentials: AssumeRoleCommandOutput = {
    $metadata: {},
    Credentials: {
      AccessKeyId: "test",
      SecretAccessKey: "test",
      SessionToken: "test",
      Expiration: new Date(),
    },
  };
  const sts: { send(command: AssumeRoleCommand): Promise<AssumeRoleCommandOutput> } =
    STSClient.prototype;
  const assume = vi.spyOn(sts, "send").mockResolvedValue(credentials);
  await expect(awsAccountAccess(options).verify()).rejects.toMatchObject({
    code: "COMPUTE_ROLE_TRUST",
  });
  const ids = assume.mock.calls.map(([command]) => command.input.ExternalId);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(externalId);
  expect(ids[1]).toMatch(/^openship-[a-f0-9]{64}$/);
  expect(ids[1]).not.toBe(externalId);
  assume
    .mockReset()
    .mockResolvedValueOnce(credentials)
    .mockRejectedValueOnce(Object.assign(new Error(), { name: "AccessDenied" }));
  await expect(awsAccountAccess(options).verify()).resolves.toBeUndefined();
});

it("refuses to take over an existing Azure resource when the stack is missing", async () => {
  const api = azureMachineProvider({
    group: "team-rg",
    subscription: crypto.randomUUID(),
    tenant: crypto.randomUUID(),
    client: crypto.randomUUID(),
    secret: "test-secret",
  });
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
    const url = new URL(String(u));
    if (url.origin === "https://login.microsoftonline.com")
      return Response.json({ access_token: "test-token" });
    expect(init?.method).toBe("GET");
    return url.pathname.includes("/networkInterfaces/")
      ? Response.json({ id: url.pathname })
      : Response.json({}, { status: 404 });
  });
  await expect(
    api.ensure({ ...request, spec: { ...request.spec, region: "eastus", size: "Standard_B2s" } }),
  ).rejects.toMatchObject({ code: "COMPUTE_OWNERSHIP" });
  expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
});

it("requires the same AWS stack and destination tag before reading a VM or deleting its stack", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  const stack = {
    StackId: "replacement",
    StackStatus: "CREATE_COMPLETE",
    Tags: [{ Key: "openship:destination", Value: id }],
  };
  const cf = vi
    .spyOn(CloudFormationClient.prototype, "send")
    .mockImplementation(async () => ({ Stacks: [stack] }));
  const ec2 = vi.spyOn(EC2Client.prototype, "send");
  await expect(api.readMachine(id, "original")).rejects.toMatchObject({
    code: "COMPUTE_OWNERSHIP",
  });
  await expect(api.remove({ ...request, resourceId: "original" })).rejects.toMatchObject({
    code: "COMPUTE_OWNERSHIP",
  });
  await expect(api.reconcilePower(id, "original", "stop", 1)).rejects.toMatchObject({code:"COMPUTE_OWNERSHIP"});
  stack.Tags[0].Value = "different-destination";
  await expect(api.readMachine(id, "replacement")).rejects.toMatchObject({
    code: "COMPUTE_OWNERSHIP",
  });
  expect(ec2).not.toHaveBeenCalled();
  expect(cf.mock.calls.map(([command]) => command.constructor.name)).toEqual(
    Array(4).fill("DescribeStacksCommand"),
  );
});

it("does not report a rolled-back AWS resize as ready or resubmit its failed attempt", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  const aws = vi
    .spyOn(CloudFormationClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      if (cmd.constructor.name === "DescribeStacksCommand")
        return {
          Stacks: [
            {
              StackId: "stack-1",
              StackStatus: "UPDATE_ROLLBACK_COMPLETE",
              Tags: [
                { Key: "openship:destination", Value: id },
                { Key: "openship:revision", Value: "1" },
              ],
              Outputs: [{ OutputKey: "Image", OutputValue: "ami-123" }],
            },
          ],
        };
      if (cmd.constructor.name === "DescribeStackEventsCommand")
        return { StackEvents: [{ ClientRequestToken: "os-" + id.replaceAll("-", "") + "-2" }] };
      throw new Error("Unexpected AWS write");
    });
  await expect(api.ensure(request)).rejects.toMatchObject({ code: "COMPUTE_PROVIDER_FAILED" });
  expect(aws).toHaveBeenCalledTimes(2);
});

it("uses EC2 inventory filters and tells an older deployment role which read permission is missing", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  const ec2: { send(command: DescribeInstancesCommand): Promise<DescribeInstancesCommandOutput> } =
    EC2Client.prototype;
  const send = vi.spyOn(ec2, "send").mockResolvedValueOnce({
    $metadata: {},
    Reservations: [
      {
        Instances: [
          { InstanceId: "i-linux", PrivateIpAddress: "10.0.0.3" },
          { InstanceId: "i-win", Platform: "Windows" },
          { InstanceId: "i-mac", Architecture: "arm64_mac" },
          { InstanceId: "i-managed", Tags: [{ Key: "openship:destination", Value: id }] },
        ],
      },
    ],
    NextToken: "another-page",
  });
  expect(await api.inventory({ cursor: "page" })).toEqual({
    machines: [{ id: "i-linux", name: "i-linux", region: "us-east-1", sshHost: "10.0.0.3" }],
    nextCursor: "another-page",
  });
  expect(send.mock.calls[0][0].input).toMatchObject({ NextToken: "page", MaxResults: 50 });
  send.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "UnauthorizedOperation" }));
  await expect(api.inventory({ machineId: "i-linux" })).rejects.toMatchObject({
    code: "COMPUTE_INVENTORY_ACCESS",
  });
  expect(send.mock.calls[1][0].input.Filters).toContainEqual({
    Name: "instance-id",
    Values: ["i-linux"],
  });
});

it("pages Azure inventory within the connected group and only resolves networking for the selected VM", async () => {
  const subscription = crypto.randomUUID();
  const group = "/subscriptions/" + subscription + "/resourceGroups/team-rg";
  const machines = group + "/providers/Microsoft.Compute/virtualMachines";
  const api = azureMachineProvider({
    tenant: crypto.randomUUID(),
    client: crypto.randomUUID(),
    secret: "fixture",
    subscription,
    group: "team-rg",
  });
  let nextLink: string | undefined =
    "https://management.azure.com" + machines + "?$skipToken=second";
  const observed: URL[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === "https://login.microsoftonline.com")
      return Response.json({ access_token: "fixture" });
    observed.push(url);
    expect(init?.method).toBe("GET");
    expect(url.origin).toBe("https://management.azure.com");
    const vm = {
      name: "app",
      location: "eastus",
      properties: {
        storageProfile: { osDisk: { osType: "Linux" } },
        networkProfile: {
          networkInterfaces: [
            {
              id:
                group.replace("team-rg", "other") +
                "/providers/Microsoft.Network/networkInterfaces/private",
            },
          ],
        },
      },
    };
    if (url.pathname === machines + "/app") return Response.json(vm);
    expect(url.pathname).toBe(machines);
    return Response.json({
      value: [vm, { ...vm, name: "managed", tags: { "openship-destination": "existing" } }],
      nextLink,
    });
  });
  const first = await api.inventory({});
  expect(first.nextCursor).toBe("second");
  expect(first.machines.map((vm) => vm.id)).toEqual(["app"]);
  nextLink = undefined;
  await api.inventory({ cursor: first.nextCursor });
  expect(observed.at(-1)?.searchParams.get("$skiptoken")).toBe("second");
  expect((await api.inventory({ machineId: "app" })).machines[0].sshHost).toBeUndefined();
  nextLink = "https://other.example" + machines + "?$skiptoken=second";
  await expect(api.inventory({})).rejects.toThrow("continuation");
  expect(observed).toHaveLength(4);
});

it("reports the failed VM step during AWS rollback and after it finishes without leaking event text", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  let status = "ROLLBACK_IN_PROGRESS";
  vi.spyOn(CloudFormationClient.prototype, "send").mockImplementation(async (cmd: any) => {
    if (cmd.constructor.name === "DescribeStacksCommand")
      return {
        Stacks: [
          {
            StackId: "stack",
            StackStatus: status,
            Tags: [{ Key: "openship:destination", Value: id }],
          },
        ],
      };
    expect(cmd.constructor.name).toBe("DescribeStackEventsCommand");
    expect(cmd.input.StackName).toBe("stack");
    return {
      StackEvents: [
        { ResourceStatus: "CREATE_FAILED", ResourceStatusReason: "Resource creation cancelled" },
        {
          ResourceType: "AWS::EC2::Instance",
          ResourceStatus: "CREATE_FAILED",
          ResourceStatusReason:
            "Your requested instance type is not supported in the selected availability zone. Private diagnostic 123.",
        },
      ],
    };
  });
  const rollback = await api.ensure(request);
  expect(rollback).toMatchObject({
    state: "pending",
    step: "rolling_back",
    resourceId: "stack",
    error: expect.stringContaining("availability zone"),
  });
  expect(JSON.stringify(rollback)).not.toContain("Private diagnostic");
  status = "ROLLBACK_COMPLETE";
  expect(await api.ensure(request)).toEqual({ ...rollback, state: "failed" });
  for (status of ["ROLLBACK_FAILED", "CREATE_FAILED"])
    expect(await api.ensure(request)).toMatchObject({
      state: "failed",
      step: "cleanup_required",
      resourceId: "stack",
    });
});

it("refuses a new stack before it incurs charges when no standard zone offers the size or the role cannot look it up", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  const stacks = vi
    .spyOn(CloudFormationClient.prototype, "send")
    .mockRejectedValue(Object.assign(new Error("does not exist"), { name: "ValidationError" }));
  const client: {
    send(
      command: DescribeInstanceTypeOfferingsCommand,
    ): Promise<DescribeInstanceTypeOfferingsCommandOutput>;
  } = EC2Client.prototype;
  const ec2 = vi
    .spyOn(client, "send")
    .mockResolvedValueOnce({
      $metadata: {},
      InstanceTypeOfferings: [{ Location: "us-east-1-atl-2a" }],
      NextToken: "next",
    })
    .mockResolvedValueOnce({ $metadata: {}, InstanceTypeOfferings: [] })
    .mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "UnauthorizedOperation" }));
  await expect(api.ensure(request)).rejects.toMatchObject({ code: "COMPUTE_SIZE_UNAVAILABLE" });
  expect(ec2.mock.calls[1][0].input).toMatchObject({
    NextToken: "next",
    LocationType: "availability-zone",
  });
  await expect(api.ensure(request)).rejects.toMatchObject({ code: "COMPUTE_ZONE_ACCESS" });
  ec2.mockRejectedValueOnce(Object.assign(new Error("denied by STS"), { name: "AccessDenied" }));
  await expect(api.ensure(request)).rejects.toMatchObject({ code: "COMPUTE_AUTH" });
  expect(
    stacks.mock.calls.every(([command]) => command.constructor.name === "DescribeStacksCommand"),
  ).toBe(true);
});

it("keeps Azure validation and cleanup pending and returns a safe terminal failure to the shared workflow", async () => {
  const api = azureMachineProvider({
    group: "group",
    subscription: crypto.randomUUID(),
    tenant: crypto.randomUUID(),
    client: crypto.randomUUID(),
    secret: "fixture",
  });
  let provisioningState = "validating";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).startsWith("https://login.microsoftonline.com/"))
      return Response.json({ access_token: "fixture" });
    expect(init?.method).toBe("GET");
    if (String(input).includes("/virtualMachines/")) return Response.json({}, {status:404});
    return Response.json({
      id: "stack",
      tags: { "openship-destination": id, "openship-revision": String(request.revision) },
      properties: {
        provisioningState,
        error: { code: "QuotaExceeded", message: "private diagnostic" },
      },
    });
  });
  for (const state of ["validating", "waiting", "updatingDenyAssignments", "deletingResources"]) {
    provisioningState = state;
    await expect(api.ensure(request)).resolves.toEqual({ state: "pending", resourceId: "stack" });
    await expect(api.remove(request)).resolves.toEqual({ state: "pending", resourceId: "stack" });
  }
  provisioningState = "failed";
  const result = await api.ensure(request);
  expect(result).toMatchObject({
    state: "failed",
    resourceId: "stack",
    error: expect.stringContaining("QuotaExceeded"),
  });
  expect(JSON.stringify(result)).not.toContain("private diagnostic");
});

it("leaves the subnet of a legacy AWS stack unpinned on an update", async () => {
  const api = awsMachineProvider({ roleArn, region: "us-east-1", externalId });
  const ec2 = vi.spyOn(EC2Client.prototype, "send");
  const cloudformation = vi
    .spyOn(CloudFormationClient.prototype, "send")
    .mockImplementation(async (cmd: any) => {
      if (cmd.constructor.name === "DescribeStacksCommand")
        return {
          Stacks: [
            {
              StackId: "existing",
              StackStatus: "CREATE_COMPLETE",
              Tags: [
                { Key: "openship:destination", Value: id },
                { Key: "openship:revision", Value: "1" },
              ],
              Outputs: [{ OutputKey: "Image", OutputValue: "ami-123" }],
            },
          ],
        };
      expect(cmd.constructor.name).toBe("UpdateStackCommand");
      const template = JSON.parse(cmd.input.TemplateBody);
      expect(template.Resources.Subnet.Properties).not.toHaveProperty("AvailabilityZone");
      expect(template.Outputs).not.toHaveProperty("AvailabilityZone");
      return {};
    });
  await expect(api.ensure(request)).resolves.toEqual({ state: "pending", resourceId: "existing" });
  expect(cloudformation).toHaveBeenCalledTimes(2);
  expect(ec2).not.toHaveBeenCalled();
});
