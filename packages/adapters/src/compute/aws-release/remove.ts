import { createHash } from "node:crypto";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import {
  GetWebFunctionCommand,
  DeleteWebFunctionCommand,
  LambdaWebClient,
} from "@aws-sdk/client-lambda-web";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { ownedWebFunctionTags } from "./lambda";
import { deleteOwnedStack, poll, readOwnedStack } from "./stacks";
import { releaseStorage, removeReleaseObjects } from "./storage";

export function awsReleaseName(options: AwsAccountOptions, project: string) {
  // The project id already identifies the deployable environment and its live endpoint.
  return (
    "os-app-" +
    createHash("sha256")
      .update(JSON.stringify([options.externalId, project]))
      .digest("hex")
      .slice(0, 32)
  );
}

/** Shared by project deletion and a full release withdrawing its last HTTP route.
 * Use the owned stack's actual distribution, never aliases from the new plan. */
export async function removeReleaseSite(
  cf: CloudFormationClient,
  name: string,
  projectId: string,
  signal: AbortSignal,
  progress: (message: string) => Promise<void>,
  releaseDomains?: (target: string, aliases: string[]) => Promise<void>,
) {
  if (releaseDomains) await progress("Checking the CloudFront distribution and its DNS records.");
  await deleteOwnedStack(
    cf, name + "-site", projectId, signal,
    () => progress("Waiting for AWS to disable and remove the CloudFront distribution."),
    async (site) => {
      if (!releaseDomains || !site.Outputs?.some((o) => o.OutputKey === "Domain" && o.OutputValue)) return;
      const { CloudFrontClient } = await import("@aws-sdk/client-cloudfront");
      const { readSiteDistribution } = await import("./domains");
      const edge = new CloudFrontClient({ region: "us-east-1", credentials: cf.config.credentials });
      try {
        const distribution = await readSiteDistribution(cf, edge, site, signal).catch((error) => {
          if (error instanceof Error && error.name === "NoSuchDistribution") return undefined;
          throw error;
        });
        if (distribution)
          await releaseDomains(distribution.domain, distribution.config.Aliases?.Items ?? []);
      } finally {
        edge.destroy();
      }
    },
  );
}

export async function removeAwsRelease(
  options: AwsAccountOptions,
  projectId: string,
  kind: "static" | "node" | "compose",
  releaseDomains?: (target: string, aliases: string[]) => Promise<void>,
  onProgress?: (message: string) => Promise<void>,
  wipeVolumes = false,
) {
  const { config, account } = awsAccountAccess(options);
  const name = awsReleaseName(options, projectId);
  const signal = AbortSignal.timeout(40 * 60_000);
  const opts = { abortSignal: signal };
  const cf = new CloudFormationClient(config);
  const lambda = new LambdaWebClient(config);
  const s3 = releaseStorage(config);
  const stack = (id: string) => readOwnedStack(cf, id, projectId, signal);
  let lastMessage: string | undefined;
  let lastReported = 0;
  async function progress(message: string) {
    if (message === lastMessage && Date.now() - lastReported < 30_000) return;
    await onProgress?.(message);
    lastMessage = message;
    lastReported = Date.now();
  }
  const removeStack = (name: string, message: string) =>
    deleteOwnedStack(cf, name, projectId, signal, () => progress(message));
  try {
    await removeReleaseSite(cf, name, projectId, signal, progress, releaseDomains);
    if (kind === "compose") {
      const { removeComposeBuilds } = await import("../aws-compose/build");
      await removeStack(name + "-services", "Removing ECS services, schedules and routing rules.");
      await removeStack(name + "-jobs", "Removing ECS job definitions.");
      const { drainComposeTasks } = await import("../aws-compose/delivery");
      await drainComposeTasks(options, projectId, signal, progress);
      await removeStack(name + "-bindings", "Removing runtime secrets.");
      const { removeComposeFoundation } = await import("../aws-compose/retention");
      await removeComposeFoundation(
        cf,
        s3,
        account,
        name,
        projectId,
        wipeVolumes,
        signal,
        progress,
      );
      await removeComposeBuilds(options, projectId, name, signal, progress);
      return;
    }
    await removeStack(name + "-pages", "Removing the CloudFront release store.");
    if (kind === "node") {
      const lambdaMessage = "Removing the Lambda application and its endpoints.";
      await progress(lambdaMessage);
      const missing = (e: unknown) => e instanceof Error && e.name === "ResourceNotFoundException";
      const read = () =>
        lambda.send(new GetWebFunctionCommand({ functionName: name }), opts).catch((e) => {
          if (!missing(e)) throw e;
          return undefined;
        });
      const fn = await read();
      if (fn) {
        await ownedWebFunctionTags(lambda, fn.functionArn, projectId, signal);
        if (fn.state !== "Deleting")
          await lambda
            .send(new DeleteWebFunctionCommand({ functionName: name }), opts)
            .catch((error) => {
              if (!missing(error)) throw error;
            });
        await poll(async () => {
          const current = await read();
          if (!current) return true;
          if (current.state === "Failed")
            throw new Error(current.stateReason || "AWS could not remove the Lambda application.");
          await progress(lambdaMessage);
        }, signal);
      }
    }
    const store = await stack(name);
    const bucket = store?.Outputs?.find((o) => o.OutputKey === "Bucket")?.OutputValue;
    if (bucket && !["DELETE_IN_PROGRESS", "DELETE_COMPLETE"].includes(store?.StackStatus ?? "")) {
      const emptying = () => progress("Removing release files and their versions from S3.");
      await emptying();
      await removeReleaseObjects(s3, bucket, account, "", signal, emptying).catch((error) => {
        if (!(error instanceof Error && error.name === "NoSuchBucket")) throw error;
      });
    }
    await removeStack(name + "-builder", "Removing the CodeBuild project and its role.");
    await removeStack(name, "Waiting for AWS to remove the release storage stack.");
  } finally {
    cf.destroy();
    lambda.destroy();
    s3.destroy();
  }
}
