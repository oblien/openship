import { AppError } from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { DeleteObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import {
  CloudFormationClient,
  CreateStackCommand,
  GetTemplateCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  DescribeStackResourceCommand,
  UpdateStackCommand,
  type Stack,
} from "@aws-sdk/client-cloudformation";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export async function poll<T>(read: () => Promise<T | undefined>, signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted();
    const value = await read();
    if (value !== undefined) return value;
    await sleep(4000, undefined, { signal });
  }
}

export async function readOwnedStack(
  client: CloudFormationClient,
  name: string,
  owner: string,
  signal?: AbortSignal,
) {
  try {
    const result = await client.send(new DescribeStacksCommand({ StackName: name }), {
      abortSignal: signal,
    });
    const stack = result.Stacks?.[0];
    if (
      !stack?.StackId ||
      !stack.Tags?.some((t) => t.Key === "openship:project" && t.Value === owner)
    )
      throw new Error("AWS stack ownership could not be verified.");
    return stack;
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "ValidationError" &&
      /does not exist/i.test(error.message)
    )
      return undefined;
    throw error;
  }
}

export async function deployedTemplate<T>(
  stacks: CloudFormationClient,
  stackId: string,
  signal: AbortSignal,
): Promise<T> {
  const response = await stacks.send(
    new GetTemplateCommand({ StackName: stackId, TemplateStage: "Original" }),
    { abortSignal: signal },
  );
  if (!response.TemplateBody) throw new Error("AWS did not return the deployed template.");
  return JSON.parse(response.TemplateBody);
}

export function stackOutputs(stack?: Stack) {
  return Object.fromEntries((stack?.Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
}

export function reusableSite(site: Stack | undefined, fingerprint: string) {
  const outputs = stackOutputs(site);
  if (
    site &&
    ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
      site.StackStatus ?? "",
    ) &&
    outputs.Domain &&
    outputs.DistributionId &&
    outputs.DeliveryConfig === fingerprint
  )
    return outputs;
}

export async function publishedSiteStack(
  stacks: CloudFormationClient,
  name: string,
  projectId: string,
  hostname: string,
  signal: AbortSignal,
) {
  const stack = await readOwnedStack(stacks, name + "-site", projectId, signal);
  if (!stack || stack.Outputs?.find((o) => o.OutputKey === "Domain")?.OutputValue !== hostname)
    throw new AppError(
      "The active release does not match this project's distribution.",
      409,
      "HOSTING_DOMAIN_MISMATCH",
    );
  return stack;
}

export async function siteDistributionId(
  stacks: CloudFormationClient,
  stack: Stack,
  signal: AbortSignal,
) {
  // Current site templates expose Ref(Distribution) alongside its domain. Only
  // older stacks need the extra DescribeStackResource permission and round trip.
  const id = stack.Outputs?.find((o) => o.OutputKey === "DistributionId")?.OutputValue;
  if (id) return id;
  const { StackResourceDetail: resource } = await stacks.send(
    new DescribeStackResourceCommand({
      StackName: stack.StackId,
      LogicalResourceId: "Distribution",
    }),
    { abortSignal: signal },
  );
  if (resource?.ResourceType !== "AWS::CloudFront::Distribution" || !resource.PhysicalResourceId)
    throw new Error("CloudFormation could not identify the project's distribution.");
  return resource.PhysicalResourceId;
}

interface TemplateStorage {
  s3: S3Client;
  bucket: string;
  account: string;
}

type TemplateSource = TemplateStorage | (() => Promise<TemplateStorage>);

// CloudFormation limits inline bodies to 51,200 bytes and S3 templates to 1 MiB.
// The private staging lifecycle also expires abandoned submissions after a crash.
async function stackSource(template: object, signal: AbortSignal, storage?: TemplateSource) {
  const body = JSON.stringify(template);
  if (Buffer.byteLength(body) <= 51_200)
    return { source: { TemplateBody: body }, cleanup: undefined };
  if (Buffer.byteLength(body) > 1024 * 1024)
    throw new AppError(
      "The AWS template exceeds 1 MiB. Reduce the number of resources.",
      400,
      "AWS_TEMPLATE_SIZE",
    );
  if (!storage) throw new Error("This CloudFormation template needs private S3 storage.");
  const { s3, bucket: Bucket, account: ExpectedBucketOwner } =
    typeof storage === "function" ? await storage() : storage;
  const Key = "staging/cloudformation/" + randomUUID() + ".json";
  const region = await s3.config.region();
  const { VersionId } = await s3.send(
    new PutObjectCommand({
      Bucket,
      Key,
      ExpectedBucketOwner,
      Body: body,
      ContentType: "application/json",
      IfNoneMatch: "*",
      ServerSideEncryption: "AES256",
    }),
    { abortSignal: signal },
  );
  if (!VersionId || VersionId === "null")
    throw new Error("CloudFormation templates require a versioned project bucket.");
  return {
    source: {
      TemplateURL: `https://s3.${region}.amazonaws.com/${Bucket}/${Key}?versionId=${encodeURIComponent(VersionId)}`,
    },
    cleanup: async () => {
      await s3
        .send(new DeleteObjectCommand({ Bucket, Key, ExpectedBucketOwner, VersionId }), {
          abortSignal: AbortSignal.timeout(15_000),
        })
        .catch((error) =>
          diagnostics.warn("aws-release", "Could not remove the staged AWS template", error),
        );
    },
  };
}

export interface StackUpdatePolicy {
  deleteOnFailure?: boolean;
  requireExisting?: boolean;
  prepareUpdate?: (stack: Stack) => Promise<object>;
}

interface StackOptions extends StackUpdatePolicy {
  update?: boolean;
  observe?: (
    stack: Stack,
    signal: AbortSignal,
    requestToken?: string,
  ) => Promise<string | undefined>;
  templateStorage?: TemplateSource;
}

export async function ensureStack(
  client: CloudFormationClient,
  name: string,
  owner: string,
  template: object,
  signal: AbortSignal,
  {
    update,
    deleteOnFailure,
    observe,
    prepareUpdate,
    requireExisting,
    templateStorage,
  }: StackOptions = {},
) {
  let stackId = name;
  const read = () => readOwnedStack(client, stackId, owner, signal);
  let stack = await read();
  if (deleteOnFailure && stack?.StackId) stackId = stack.StackId;
  if (
    !update &&
    (stack?.StackStatus === "CREATE_COMPLETE" || stack?.StackStatus === "UPDATE_COMPLETE")
  )
    return stackOutputs(stack);
  if (update && stack?.StackStatus?.endsWith("_IN_PROGRESS")) {
    await poll(async () => {
      const current = await read();
      if (current) await observe?.(current, signal);
      return current?.StackStatus?.endsWith("_IN_PROGRESS") ? undefined : true;
    }, signal);
    // AWS keeps deleted stacks queryable by ID. Recheck the name and its
    // ownership before deciding between a fresh create and an update.
    stackId = name;
    stack = await read();
    if (deleteOnFailure && stack?.StackId) stackId = stack.StackId;
  }
  if (stack?.StackStatus === "ROLLBACK_COMPLETE" && update) {
    const cause = await observe?.(stack, signal);
    throw new Error(
      `CloudFormation rolled back creation of ${name}. ${cause ?? stack.StackStatusReason ?? "Check the failed resource in the stack events before retrying."}`,
    );
  }
  if (requireExisting && !stack) throw new Error("The deployed AWS stack is missing.");
  const prepared =
    !stack || update
      ? await stackSource(
          stack && prepareUpdate ? await prepareUpdate(stack) : template,
          signal,
          templateStorage,
        )
      : undefined;
  // Remove the exact version immediately on a definitive rejection. With an
  // ambiguous transport failure AWS may still need the template, so leave it
  // to the staging lifecycle instead.
  const rejected = async (error: unknown) => {
    if (
      error instanceof Error &&
      (error.name === "ValidationError" ||
        error.name === "AlreadyExistsException" ||
        ("$fault" in error && error.$fault === "client"))
    )
      await prepared?.cleanup?.();
  };
  const input = {
    ClientRequestToken: randomUUID(),
    StackName: name,
    ...prepared?.source,
    Capabilities: ["CAPABILITY_IAM" as const],
    Tags: [{ Key: "openship:project", Value: owner }],
  };
  if (!stack) {
    signal.throwIfAborted();
    // Once submitted, observe AWS's acknowledgement before cancellation starts looking
    // for this stack. The normal poll below still honours Stop immediately.
    const created = await client
      .send(
        new CreateStackCommand({
          ...input,
          ...(deleteOnFailure && { OnFailure: "DELETE" }),
        }),
        { abortSignal: AbortSignal.timeout(90_000) },
      )
      .catch(async (error) => {
        await rejected(error);
        if (update || !(error instanceof Error) || error.name !== "AlreadyExistsException")
          throw error;
        const concurrent = await read();
        if (!concurrent?.StackId) throw error;
        return { StackId: concurrent.StackId };
      });
    // A deleted temporary stack is still readable by its ID.
    stackId = created.StackId ?? name;
  } else if (update) {
    try {
      await client.send(new UpdateStackCommand(input), { abortSignal: signal });
    } catch (error) {
      if (!(
        error instanceof Error &&
        error.name === "ValidationError" &&
        /no updates are to be performed/i.test(error.message)
      )) {
        await rejected(error);
        throw error;
      }
      if (
        ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
          stack.StackStatus ?? "",
        )
      ) {
        await prepared?.cleanup?.();
        return stackOutputs(stack);
      }
    }
  }
  return poll(async () => {
    const current = await read();
    if (!current) return;
    // A worker rejoining an existing creation did not issue its request token.
    const cause = await observe?.(
      current,
      signal,
      stack && !update ? undefined : input.ClientRequestToken,
    );
    const removingFailedBuild =
      deleteOnFailure &&
      (current.StackStatus === "ROLLBACK_IN_PROGRESS" ||
        current.StackStatus === "DELETE_IN_PROGRESS");
    if (current.StackStatus?.endsWith("_IN_PROGRESS") && !removingFailedBuild) return;
    await prepared?.cleanup?.();
    if (!["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(current.StackStatus ?? "")) {
      throw new Error(
        name +
          " reached " +
          current.StackStatus +
          ". " +
          (cause ?? current.StackStatusReason ?? "See the CloudFormation stack events."),
      );
    }
    return stackOutputs(current);
  }, signal);
}

export async function removeBuildStack(client: CloudFormationClient, name: string, owner: string) {
  const stack = await readOwnedStack(client, name, owner);
  if (stack && stack.StackStatus !== "DELETE_IN_PROGRESS")
    await client.send(new DeleteStackCommand({ StackName: stack.StackId }));
}

/** Follow the verified stack ID even if a replacement with the same name appears. */
export async function deleteOwnedStack(
  client: CloudFormationClient,
  name: string,
  owner: string,
  signal: AbortSignal,
  onProgress?: () => Promise<void>,
  beforeDelete?: (stack: Stack) => Promise<void>,
) {
  const stack = await readOwnedStack(client, name, owner, signal);
  if (!stack?.StackId || stack.StackStatus === "DELETE_COMPLETE") return;
  const id = stack.StackId;
  await onProgress?.();
  if (stack.StackStatus !== "DELETE_IN_PROGRESS") {
    await beforeDelete?.(stack);
    await client.send(new DeleteStackCommand({ StackName: id }), { abortSignal: signal });
  }
  await poll(async () => {
    const current = await readOwnedStack(client, id, owner, signal);
    if (!current || current.StackStatus === "DELETE_COMPLETE") return true;
    if (current.StackStatus === "DELETE_FAILED")
      throw new Error(
        "CloudFormation could not delete " +
          name +
          ". " +
          (current.StackStatusReason || "Check its stack events and retry."),
      );
    await onProgress?.();
  }, signal);
}
