import { createHash } from "node:crypto";
import { AppError } from "@repo/core";
import { awsAccountAccess, type AwsAccountOptions } from "../aws-account";
import { diagnostics } from "@repo/core/diagnostics";
import { CloudFormationClient, DeleteStackCommand } from "@aws-sdk/client-cloudformation";
import {
  BatchGetBuildsCommand,
  ListBuildsForProjectCommand,
  CodeBuildClient,
  StopBuildCommand,
} from "@aws-sdk/client-codebuild";
import type { S3Client } from "@aws-sdk/client-s3";
import { deliverCheckout, eraseCheckout } from "./checkout";
import { buildCachePrefix } from "./build-cache";
import { findProjectJob, startProjectJob, stageProjectJob, type ImageBuild } from "./project-builder";
import { jobCacheOutput, saveJobCache } from "./job-cache";
import { releaseStorage, removeReleaseObjects } from "./storage";
import { awsReleaseName } from "./remove";
import type { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { codeBuildOutput } from "./build-output";
import { poll, readOwnedStack, removeBuildStack } from "./stacks";
import type { AwsReleaseRequest } from "./index";

export async function buildRelease(
  request: AwsReleaseRequest,
  stacks: CloudFormationClient,
  builds: CodeBuildClient,
  cloudLogs: CloudWatchLogsClient,
  s3: S3Client,
  bucket: string,
  logGroup: string,
  release: string,
  signal: AbortSignal,
  projectBuilder: string,
  account: string,
  images?: ImageBuild,
) {
  const { projectId, progress } = request;
  const builder = "os-build-" + release;
  const opts = { abortSignal: signal };
  let buildId: string | undefined;
  let credentialVersion: string | undefined;
  let remoteCheckout: boolean | undefined;
  const region = await stacks.config.region();
  const jobArn = (id: string) => `arn:aws:codebuild:${region}:${account}:build/${id}`;
  const cachePrefix = images ? undefined : buildCachePrefix(request);
  let workspace = release;
  let legacy = false;
  try {
    if (request.previousBuildId && (images || /^os-app-[a-f0-9]{32}-(image-)?builder:/.test(request.previousBuildId)) &&
        !request.previousBuildId.startsWith(projectBuilder + ":"))
      throw new AppError("The saved CodeBuild job belongs to a different project.", 409, "DEPLOYMENT_INTERRUPTED");
    let terminal = false;
    if (request.previousBuildId?.startsWith(projectBuilder + ":")) {
      const job = await findProjectJob(builds, projectBuilder, release, signal, request.previousBuildId);
      if (!job)
        throw new AppError("Could not verify that the saved CodeBuild job belongs to this deployment.", 409, "DEPLOYMENT_INTERRUPTED");
      terminal = !!job.buildComplete || (!!job.buildStatus && job.buildStatus !== "IN_PROGRESS");
      if (images && request.buildCompleted && job.buildStatus !== "SUCCEEDED")
        throw new AppError("The saved CodeBuild job did not complete successfully.", 409,
          terminal ? "MANAGED_BUILD_FAILED" : "MANAGED_RELEASE_PENDING");
    }
    if (request.buildCompleted && request.previousBuildId)
      return request.previousBuildId.startsWith(projectBuilder + ":") ? jobArn(request.previousBuildId) : release;
    buildId = request.previousBuildId;
    const legacyStack = !images && !buildId ? await poll(async () => {
      const stack = await readOwnedStack(stacks, builder, projectId, signal);
      return stack?.StackStatus?.endsWith("_IN_PROGRESS") ? undefined : { stack };
    }, signal) : undefined;
    const legacyProject = legacyStack?.stack?.Outputs?.find(o => o.OutputKey === "Builder")?.OutputValue;
    if (!buildId && legacyProject) {
      const jobs = await builds.send(new ListBuildsForProjectCommand({ projectName: legacyProject }), opts);
      buildId = jobs.ids?.[0];
      if (!buildId) await removeBuildStack(stacks, builder, projectId);
    }
    if (!buildId && request.recovering) {
      // A crash can occur on either side of StartBuild, including during
      // pre-deploy backups. Search the owned project without resubmitting.
      const shared = await readOwnedStack(stacks, projectBuilder, projectId, signal);
      if (shared?.Outputs?.some(o => o.OutputKey === "Builder" && o.OutputValue === projectBuilder)) {
        const job = await findProjectJob(builds, projectBuilder, release, signal);
        buildId = job?.id;
        terminal = !!job?.buildComplete || (!!job?.buildStatus && job.buildStatus !== "IN_PROGRESS");
      }
      if (!buildId)
        throw new AppError("No CodeBuild job was submitted for the interrupted deployment. Redeploy to retry.",
          409, "DEPLOYMENT_INTERRUPTED");
    }
    if (!buildId) {
      buildId = await startProjectJob({ request, stacks, builds, s3, projectBuilder, projectId, bucket, logGroup, cachePrefix, release, region, signal, images });
    }
    legacy = !buildId.startsWith(projectBuilder + ":");
    if (!request.previousBuildId) await request.saveBuildId(buildId);
    if (!legacy) {
      workspace = jobArn(buildId);
      remoteCheckout = true;
      if (!images || !terminal)
        await stageProjectJob(s3, bucket, request, release, workspace, cachePrefix, signal, images);
    }
    progress("AWS build job " + buildId);
    let reportedTiming: string | undefined;
    let lastPhase: string | undefined;
    let lastActivity = Date.now();
    const readOutput = codeBuildOutput(cloudLogs, logGroup, (message) => {
      lastActivity = Date.now();
      progress(message);
    });
    await poll(async () => {
      const response = await builds.send(new BatchGetBuildsCommand({ ids: [buildId!] }), opts);
      const build = response.builds?.[0];
      if (!build) throw new AppError("The CodeBuild job could not be found.", 409, "DEPLOYMENT_INTERRUPTED");
      const phase = build.phases?.find(p => p.phaseType === "BUILD");
      if (build.buildStatus && build.buildStatus !== "IN_PROGRESS") {
        for (const [type, key] of [["QUEUED", "jobQueue"], ["PROVISIONING", "workerProvision"]] as const) {
          const part = build.phases?.find(p => p.phaseType === type);
          if (part?.startTime && part.endTime)
            request.onPhaseMeasured?.(key, Math.max(0, part.endTime.getTime() - part.startTime.getTime()));
          else if (part?.durationInSeconds !== undefined) request.onPhaseMeasured?.(key, part.durationInSeconds * 1000);
        }
        const checkout = build.exportedEnvironmentVariables?.find(v => v.name === "OPENSHIP_CHECKOUT_MS")?.value;
        if (/^\d{1,8}$/.test(checkout ?? "")) request.onPhaseMeasured?.("sourceCheckout", Number(checkout));
        const report = build.exportedEnvironmentVariables?.find(v => v.name === "OPENSHIP_COMMAND_TIMES")?.value;
        const times = /^(\d{0,8}),(\d{0,8})(?:,(\d{0,8}))?$/.exec(report ?? "");
        if (times) {
          for (const [index, key] of (["installCommand", "buildCommand", "artifactUpload"] as const).entries()) {
            if (times[index + 1]) request.onPhaseMeasured?.(key, Number(times[index + 1]));
          }
        }
      }
      if (phase?.startTime) {
        const start = phase.startTime.toISOString();
        const duration = phase.endTime ? Math.max(0, phase.endTime.getTime() - phase.startTime.getTime())
          : phase.phaseStatus && phase.phaseStatus !== "IN_PROGRESS" && phase.durationInSeconds != null ? phase.durationInSeconds * 1000 : null;
        const timing = start + "/" + duration;
        if (timing !== reportedTiming) {
          await request.onBuildTiming?.(buildId!, start, duration);
          reportedTiming = timing;
        }
      }
      if (build.currentPhase !== lastPhase) {
        lastPhase = build.currentPhase;
        lastActivity = Date.now();
        // DOWNLOAD_SOURCE loads OpenShip's build input. The repository is fetched in PRE_BUILD.
        if (lastPhase && lastPhase !== "COMPLETED") {
          progress(
            lastPhase === "DOWNLOAD_SOURCE"
              ? "Loading the CodeBuild build definition"
              : "CodeBuild · " + lastPhase.toLowerCase().replaceAll("_", " "),
          );
        }
      }
      if (
        !credentialVersion &&
        build.buildStatus === "IN_PROGRESS" &&
        build.currentPhase === "PRE_BUILD"
      ) {
        if (remoteCheckout === undefined) {
          // An in-flight job from an older release may already have a staged source archive.
          const stack = await readOwnedStack(stacks, builder, projectId, signal);
          remoteCheckout = !!stack?.Outputs?.some(
            (o) => o.OutputKey === "CheckoutBucket" && o.OutputValue === bucket,
          );
        }
        if (remoteCheckout) {
          progress("Authorizing source checkout in AWS");
          credentialVersion = await deliverCheckout(s3, bucket, workspace, request.checkout, signal);
        }
      }
      await readOutput(build.logs, build.buildStatus !== "IN_PROGRESS", signal);
      if (build.buildStatus === "IN_PROGRESS" && lastPhase && Date.now() - lastActivity >= 30_000) {
        const since = build.phases?.find(p => p.phaseType === lastPhase)?.startTime;
        const elapsed = since ? ` · ${Math.max(0, Math.floor((Date.now() - since.getTime()) / 1000))}s in this phase` : "";
        progress(`CodeBuild · ${lastPhase.toLowerCase().replaceAll("_", " ")} in progress${elapsed}`);
        lastActivity = Date.now();
      }
      if (build.buildStatus === "SUCCEEDED") {
        progress("CodeBuild succeeded");
        buildId = undefined;
        return true;
      }
      if (build.buildStatus !== "IN_PROGRESS") {
        const failed = build.phases?.find(
          (p) => p.phaseStatus && ["FAULT", "FAILED", "TIMED_OUT"].includes(p.phaseStatus),
        );
        const completedId = buildId;
        buildId = undefined;
        const detail = failed?.contexts?.find((context) => context.statusCode || context.message);
        // A command error quotes the entire generated buildspec. Its actual stderr was streamed above.
        const reason =
          detail?.statusCode === "COMMAND_EXECUTION_ERROR"
            ? detail.statusCode
            : detail?.message?.split("\n", 1)[0] || detail?.statusCode;
        throw new AppError(
          "CodeBuild " +
            build.buildStatus +
            (failed ? " in " + failed.phaseType : "") +
            (reason ? " (" + reason + ")" : "") +
            ". Job " +
            completedId,
          409, "MANAGED_BUILD_FAILED",
        );
      }
    }, signal);
    if (!legacy && cachePrefix) await saveJobCache(s3, bucket, cachePrefix, workspace, AbortSignal.any([signal, AbortSignal.timeout(30_000)])).catch(() => {
      diagnostics.warn("aws-release", "Could not persist the build cache.");
      signal.throwIfAborted();
      progress("Build completed without saving a shared cache snapshot");
    });
    return workspace;
  } finally {
    // The worker can receive the job ID just as Stop wins the database write.
    // Lost visibility during recovery is not a request to stop a paid job.
    const retrying = request.recovering && buildId && !request.signal.aborted;
    if (buildId && !retrying)
      await builds
        .send(new StopBuildCommand({ id: buildId }), { abortSignal: AbortSignal.timeout(30_000) })
        .catch((error) =>
          diagnostics.warn("aws-release", "Could not stop CodeBuild job " + buildId, error),
        );
    // Keep the builder discoverable until the cancellation hook confirms cleanup.
    if (!request.signal.aborted && !retrying) {
      if (credentialVersion)
        await eraseCheckout(s3, bucket, workspace, credentialVersion).catch((error) =>
          diagnostics.warn("aws-release", "Could not erase temporary checkout access", error),
        );
      // Unlike a staged site, a container release needs only its ECR digests after the job.
      if (images && workspace !== release)
        await removeReleaseObjects(s3, bucket, account, `source/${workspace}/`, AbortSignal.timeout(30_000))
          .catch((error) => diagnostics.warn("aws-release", "Could not remove image build inputs", error));
      if (legacy)
        await removeBuildStack(stacks, builder, projectId).catch((error) =>
          diagnostics.warn(
            "aws-release",
            "Could not remove temporary CodeBuild stack " + builder,
            error,
          ),
        );
    }
  }
}

export function releaseId(deploymentId: string): string {
  return createHash("sha256").update(deploymentId).digest("hex").slice(0, 32);
}

/** The worker may have lost its process before writing the paid job ID. Only
 * inspect the per-release build project from this project's owned stack. */
export async function cancelReleaseBuild(
  options: AwsAccountOptions,
  projectId: string,
  deploymentId: string,
  recordedBuildId?: string,
  imageProject?: string,
) {
  const signal = AbortSignal.timeout(90_000);
  const { config, account } = awsAccountAccess(options, signal);
  const cf = new CloudFormationClient(config);
  const builds = new CodeBuildClient(config);
  const s3 = releaseStorage(config);
  const name = "os-build-" + releaseId(deploymentId);
  const opts = { abortSignal: signal };
  try {
    const stack = imageProject ? undefined : await readOwnedStack(cf, name, projectId, signal);
    const waitForDeletion = () => poll(async () => {
      const current = await readOwnedStack(cf, name, projectId, signal);
      if (current?.StackStatus === "DELETE_FAILED")
        throw new Error("CloudFormation could not remove the temporary build project.");
      return !current || current.StackStatus === "DELETE_COMPLETE" ? true : undefined;
    }, signal);
    const deleting = stack?.StackStatus === "DELETE_IN_PROGRESS";
    const builder = !deleting && stack?.Outputs?.find((o) => o.OutputKey === "Builder")?.OutputValue;
    if (builder) {
      const jobs = await builds.send(
        new ListBuildsForProjectCommand({ projectName: builder }),
        opts,
      );
      const ids = new Set(jobs.ids);
      if (recordedBuildId?.startsWith(builder + ":")) ids.add(recordedBuildId);
      for (const id of ids) {
        const status = await builds.send(new BatchGetBuildsCommand({ ids: [id] }), opts);
        if (
          status.builds?.some(
            (job) =>
              job.id === id && job.projectName === builder && job.buildStatus === "IN_PROGRESS",
          )
        ) {
          await builds.send(new StopBuildCommand({ id }), opts);
          await poll(async () => {
            const latest = await builds.send(new BatchGetBuildsCommand({ ids: [id] }), opts);
            const job = latest.builds?.find(job => job.id === id && job.projectName === builder);
            return job?.buildComplete || (job?.buildStatus && job.buildStatus !== "IN_PROGRESS") ? true : undefined;
          }, signal);
        }
      }
    }
    // Configuration may already have been staged before the builder existed.
    const storeName = imageProject ? imageProject + "-images" : awsReleaseName(options, projectId);
    const store = await readOwnedStack(cf, storeName, projectId, signal);
    const bucket = store?.Outputs?.find(o => o.OutputKey === "Bucket")?.OutputValue;
    if (bucket) {
      const release = releaseId(deploymentId);
      const prefixes = [`source/${release}/`];
      if (!imageProject) prefixes.push(`staging/${release}/`);
      if (!stack) {
        const project = imageProject ? imageProject + "-image-builder" : storeName + "-builder";
        const shared = await readOwnedStack(cf, project, projectId, signal);
        if (shared?.Outputs?.some(o => o.OutputKey === "Builder" && o.OutputValue === project)) {
          const recorded = recordedBuildId ? await findProjectJob(builds, project, release, signal, recordedBuildId) : undefined;
          const job = recorded ?? await findProjectJob(builds, project, release, signal);
          if (job?.id) {
            if (job.buildStatus === "IN_PROGRESS") {
              await builds.send(new StopBuildCommand({ id: job.id }), opts);
              await poll(async () => {
                const latest = await findProjectJob(builds, project, release, signal, job.id);
                return latest?.buildComplete || (latest?.buildStatus && latest.buildStatus !== "IN_PROGRESS") ? true : undefined;
              }, signal);
            }
            const workspace = `arn:aws:codebuild:${options.region}:${account}:build/${job.id}`;
            prefixes.push(`source/${workspace}/`);
            if (!imageProject) prefixes.push(`staging/${workspace}/`, jobCacheOutput(workspace) + "/");
          }
        }
      }
      for (const prefix of prefixes)
        await removeReleaseObjects(s3, bucket, account, prefix, signal);
    }
    if (stack) {
      if (!deleting) await cf.send(new DeleteStackCommand({ StackName: stack.StackId }), opts);
      await waitForDeletion();
    }
  } finally {
    builds.destroy();
    s3.destroy();
    cf.destroy();
  }
}
