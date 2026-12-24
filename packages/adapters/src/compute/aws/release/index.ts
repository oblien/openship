import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { AppError } from "@repo/core";
import { classifyError, diagnosticError } from "@repo/core/diagnostics";
import { CodeBuildClient } from "@aws-sdk/client-codebuild";
import { LambdaWebClient } from "@aws-sdk/client-lambda-web";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { releaseStorage } from "./storage";
import { awsAccountAccess, type AwsAccountOptions } from "../account";
import { storageTemplate } from "./templates";
import { ensureStack, readOwnedStack } from "./stacks";
import { stackProgress } from "./stack-progress";
import { awsReleaseName } from "./remove";
import { buildRelease, releaseId } from "./build";
import { publishRelease } from "./publish";
import { withInitialSiteDomains } from "./initial-site";

import type { ManagedReleaseRequest as AwsReleaseRequest } from "../../managed-release";
export type { ManagedReleaseRequest as AwsReleaseRequest, ManagedPublication as AwsPublication, InitialSiteDomains } from "../../managed-release";

export function awsManagedReleases(options: AwsAccountOptions, egress?: { projectId: string; arn: string }) {
  return async (request: AwsReleaseRequest) => {
    if (request.instructions.kind === "compose") {
      const { deployCompose } = await import("../compose");
      return deployCompose(options, request);
    }
    const { projectId, deploymentId, instructions, progress } = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(110 * 60_000)]);
    const { config, account } = awsAccountAccess(options, signal);
    const connector = instructions.kind === "node" && egress?.projectId === projectId ? egress.arn : undefined;
    if (connector !== undefined) {
      const match = /^arn:aws:lambda:([a-z0-9-]+):(\d{12}):network-connector:[a-zA-Z0-9_-]+:[1-9]\d*$/.exec(connector);
      if (!match || match[1] !== options.region || match[2] !== account) {
        throw new AppError("Use a versioned Lambda network connector from the deployment account and region.", 400, "COMPUTE_AWS_INPUT");
      }
    }
    const name = awsReleaseName(options, projectId);
    const release = releaseId(deploymentId);
    const stacks = new CloudFormationClient(config);
    const builds = new CodeBuildClient(config);
    const s3 = releaseStorage(config);
    const cloudLogs = new CloudWatchLogsClient({ ...config, maxAttempts: 1 });
    const lambda = new LambdaWebClient(config);
    try {
      signal.throwIfAborted();
      progress(`Connecting to the AWS account · assuming the deployment role in ${options.region}`);
      await config.credentials();
      signal.throwIfAborted();
      progress("Preparing private release storage");
      // A claim may have died before the build phase. Recovery cannot create
      // infrastructure for a job which never ran.
      if (request.recovering && !(await readOwnedStack(stacks, name, projectId, signal)))
        throw new AppError("No AWS release storage exists for the interrupted deployment. Redeploy to retry.",
          409, "DEPLOYMENT_INTERRUPTED");
      const {
        Bucket: bucket,
        Role: role,
        LogGroup: logGroup,
        AssetDistribution: assetDistribution,
      } = await ensureStack(
        stacks,
        name,
        projectId,
        storageTemplate(instructions.kind === "node", name),
        signal,
        { observe: stackProgress(stacks, options.region, progress, "preparing private release storage") },
      );
      if (!bucket || !logGroup)
        throw new Error("AWS release storage is missing its bucket or build log group.");
      const workspace = await buildRelease(request, stacks, builds, cloudLogs, s3, bucket, logGroup, release, signal, name + "-builder", account);
      return await request.publish(domains => withInitialSiteDomains(
        stacks, name, projectId, domains, signal, progress, (publishSignal, initial) =>
        publishRelease(
          request,
          stacks,
          lambda,
          s3,
          bucket,
          role,
          release,
          name,
          options.region,
          publishSignal,
          assetDistribution,
          workspace,
          initial,
          connector,
        ),
      ));
    } catch (error) {
      if (request.recovering && !request.signal.aborted) {
        // A transport error can follow an accepted CloudFront/Lambda mutation.
        // Retry reconciliation of this release instead of reporting rejection.
        const statusCode = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
        const { category } = classifyError(diagnosticError(error), { statusCode });
        if (signal.aborted || (statusCode ?? 0) >= 500 ||
            ["network", "timeout", "rate_limit", "authentication", "authorization"].includes(category))
          throw new AppError("AWS could not confirm the existing release.", 503, "MANAGED_RELEASE_PENDING");
      }
      const dns = error as (NodeJS.ErrnoException & { hostname?: string }) | null;
      if (
        dns?.syscall === "getaddrinfo" &&
        (dns.code === "ENOTFOUND" || dns.code === "EAI_AGAIN") &&
        dns.hostname
      )
        throw new Error(
          `The OpenShip API host could not resolve ${dns.hostname} (${dns.code}). Check DNS on that host, then retry the deployment.`,
          { cause: error },
        );
      throw error;
    } finally {
      stacks.destroy();
      builds.destroy();
      cloudLogs.destroy();
      s3.destroy();
      lambda.destroy();
    }
  };
}
