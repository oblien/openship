import type { WorkerLinkCheck } from "../compute/cloudflare/ownership";
import { assertWorkerChange } from "../compute/cloudflare/change";
import { assertWorkerEventApproval } from "../compute/cloudflare/approval";
import { configureReleaseDomains, releaseDomainValidation } from "../projects/aws/domains";
import { planAwsCompose, awsComposeRequest } from "./compose/aws/plan";
import type { ManagedReleaseRequest } from "@repo/adapters/compute";
import { reportCaughtError } from "@repo/core/diagnostics";
import {
  AppError,
  BUILD_ENV_VARS,
  awsComposePrimaryDomain,
  envForPhase,
  cloudflareDnsEnabled,
  cloudflareFrameworkIssue,
  managedAppBuildIssue,
  workerBuildMessages,
  workerUploadAcknowledged,
  managedHostingKind,
  supportsAwsBuildMachine,
  gitProviderDefinition,
  safeReleasePath,
  validNodeReleaseEntry,
  managedDestination,
  sameManagedDestination,
  type ManagedDestination,
  CLOUD_ACCOUNTS,
  assertLocalHostExecutionAllowed,
} from "@repo/core";
import { repos, type Deployment, type Project } from "@repo/db";
import { BuildLogger } from "@repo/adapters";
import { resolveCloudAccount } from "../credentials/cloud-account";
import { buildBackgroundContext } from "../../lib/background-context";
import { projectGitProvider } from "../git/provider";
import { deploymentExternalSecrets } from "../external-secrets/runtime";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import {
  failedDomainSetup,
  nextDomainSetup,
  startHostingDomainVerification,
} from "../projects/hosting-domain-verification";
import { CloudflareApiError } from "../../lib/cloudflare-api";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import { findActiveDeployment } from "../../lib/active-deployment";
import { resolveOrgOwner } from "../../lib/org-actor";
import { decryptEnvMap } from "../../lib/encryption";
import type { DeploymentConfigSnapshot } from "./build.service";
import type { ReleaseExecution } from "./release-executor";
import { appendLog } from "./session-manager";
import { sanitizeLogText, sanitizeLogsForPersistence } from "./build-log-sanitize";
import {
  beginBuildTiming,
  recordBuildPhase,
  completeBuildTiming,
  onSuccess,
  onCancelled,
  onFailure,
  setDeploymentStatus,
  type LifecycleContext,
} from "./deployment-lifecycle";

const unsupported = (message: string) =>
  new AppError(message, 400, "MANAGED_RELEASE_CONFIGURATION");

export function assertReleaseCanPublish(
  project: Pick<Project, "disabledAt" | "lifecycleOperation">,
) {
  if (
    project.disabledAt ||
    project.lifecycleOperation?.kind === "pause" ||
    project.lifecycleOperation?.kind === "resume"
  )
    throw new AppError(
      "Resume the project before publishing a release.",
      409,
      "PROJECT_DELIVERY_PAUSED",
    );
}

export async function cancelManagedRelease(dep: Deployment, project: Project) {
  const dest = managedDestination(project);
  const snapshot = dep.meta as DeploymentConfigSnapshot | null;
  const saved = snapshot && managedDestination(snapshot);
  if (
    dep.projectId !== project.id ||
    dep.organizationId !== project.organizationId ||
    !dest ||
    (saved && !sameManagedDestination(dest, saved))
  )
    throw unsupported("The release no longer matches this project’s hosting destination.");
  if (dest.provider === "cloudflare") {
    // An expired provider token must not strand an isolated local build.
    const { cancelCloudflareBuild } = await import("@repo/adapters/compute");
    return cancelCloudflareBuild(project.id, dep.id);
  }
  const { capabilities } = await resolveCloudAccount(
    project.organizationId,
    dest.credentialId,
    dest.region,
  );
  if (capabilities.provider !== dest.provider || !capabilities.cancelRelease)
    throw unsupported("The hosting connection is unavailable.");
  if (dest.kind === "compose" && capabilities.cancelCompose)
    return capabilities.cancelCompose(project.id, dep.id, snapshot?.awsBuildId);
  await capabilities.cancelRelease(project.id, dep.id, snapshot?.awsBuildId);
}

export async function requireManagedReleaseAccount(
  org: string,
  destination: ManagedDestination,
  {
    needsDomainAccess,
    linkCheck,
  }: {
    needsDomainAccess?: boolean;
    linkCheck?: WorkerLinkCheck;
  } = {},
) {
  if (destination.provider === "cloudflare") {
    assertLocalHostExecutionAllowed();
    if (
      process.env.OPENSHIP_NATIVE === "true" &&
      process.env.OPENSHIP_NATIVE_ALLOW_HOST_EXECUTION !== "true"
    )
      throw new AppError(
        "Local builds are disabled in this installation.",
        403,
        "HOST_EXECUTION_DISABLED",
      );
  }
  const { capabilities, record } =
    destination.provider === "cloudflare" && destination.linkedWorker
      ? await resolveCloudAccount(
          org,
          destination.credentialId,
          destination.region,
          "compute",
          destination.linkedWorker,
        )
      : await resolveCloudAccount(org, destination.credentialId, destination.region);
  if (capabilities.provider !== destination.provider || !capabilities.releases)
    throw unsupported("Choose an active hosting account for this destination.");
  if (
    destination.provider === "cloudflare" &&
    needsDomainAccess &&
    !cloudflareDnsEnabled(record.publicFields)
  )
    throw new AppError(
      "Enable DNS on the Workers account to use custom domains.",
      409,
      "WORKER_DOMAIN_ACCESS",
    );
  if (destination.kind === "compose" && record.publicFields.administratorAccess !== "on")
    throw unsupported("Choose an AWS connection with administrator access for managed Compose.");
  if (
    capabilities.provider === "cloudflare" &&
    destination.provider === "cloudflare" &&
    destination.linkedWorker &&
    linkCheck
  ) {
    // Reject stale approval before reserving the name. The publisher rechecks
    // live state after the build, immediately before writing to Cloudflare.
    const { assertWorkerReplacement } = await import("@repo/adapters/compute");
    const review = await capabilities.workerReview(
      destination.linkedWorker.name,
      linkCheck === "create" ? undefined : { ...linkCheck, credentialId: destination.credentialId },
    );
    assertWorkerReplacement(review, destination.linkedWorker);
  }
  const cloudflareAccountId =
    destination.provider === "cloudflare" ? record.publicFields.accountId : undefined;
  if (destination.provider === "cloudflare" && !cloudflareAccountId)
    throw unsupported("Refresh the Cloudflare connection.");
  return { run: capabilities.releases(), cloudflareAccountId };
}

export function validateManagedRelease(snapshot: DeploymentConfigSnapshot, multi?: boolean) {
  if (snapshot.cloudflareRelease?.reviewRequired)
    throw unsupported("Review Worker resources for this environment before deploying.");
  const dest = managedDestination(snapshot);
  if (dest?.provider === "aws" && !supportsAwsBuildMachine(dest))
    throw unsupported("Choose a build machine available for this AWS region and build image.");
  if (
    !dest ||
    snapshot.deployTarget !== dest.provider ||
    (snapshot.awsRelease && snapshot.cloudflareRelease) ||
    snapshot.managedServer ||
    snapshot.serverId ||
    snapshot.managedWorkspaceId ||
    snapshot.clusterId
  )
    throw unsupported("Choose a single managed deployment destination.");
  if (dest.kind === "compose") {
    if (
      snapshot.handoverImages ||
      snapshot.handoverAppImage ||
      snapshot.roles?.length ||
      snapshot.releaseCommands?.length ||
      snapshot.runtimeImageOverride ||
      snapshot.refreshAppDeploymentId ||
      snapshot.releaseImageRef ||
      snapshot.volumes?.length
    )
      throw unsupported(
        "Use Compose service settings and a Git source or prebuilt images for ECS.",
      );
    const plan = planAwsCompose(snapshot);
    if (
      plan.services.some((s) => s.build) &&
      (snapshot.localPath ||
        !snapshot.gitOwner ||
        !snapshot.gitRepo ||
        snapshot.source !== "git" ||
        !gitProviderDefinition(snapshot.gitProvider)?.capabilities.buildCheckout ||
        !safeReleasePath(snapshot.rootDirectory ?? ""))
    )
      throw unsupported(
        "Dockerfile builds need a supported Git provider and a repository-relative source.",
      );
    return;
  }
  const buildIssue = managedAppBuildIssue(snapshot);
  if (buildIssue && snapshot.framework === "cloudflare-worker")
    throw unsupported(workerBuildMessages[buildIssue]);
  if (
    buildIssue ||
    multi ||
    snapshot.composeServices?.length ||
    snapshot.workload === "worker" ||
    snapshot.volumes?.length ||
    snapshot.runtimeImageOverride ||
    snapshot.releaseImageRef ||
    snapshot.refreshAppDeploymentId ||
    snapshot.targetServiceIds?.length
  )
    throw unsupported(
      "Managed releases support single static sites and Node HTTP apps from a Git provider with managed build checkout.",
    );
  if (dest.provider === "cloudflare") {
    const issue = cloudflareFrameworkIssue(dest, snapshot.framework, snapshot.workload);
    if (issue) throw unsupported(issue);
  } else if (snapshot.framework === "cloudflare-worker") {
    throw unsupported("Select Cloudflare Workers for a native Worker project.");
  }
  if (snapshot.workerChange) {
    if (dest.provider !== "cloudflare" || snapshot.framework !== "cloudflare-worker")
      throw unsupported("Only native Workers accept Worker configuration changes.");
    const change = snapshot.workerChange;
    assertWorkerChange(snapshot.cloudflareRelease, change, change.repair);
  }
  if (snapshot.cloudflareRelease?.events !== undefined)
    assertWorkerEventApproval(snapshot.cloudflareRelease.events);
  if (dest.kind !== managedHostingKind(snapshot.framework, snapshot.workload))
    throw unsupported(
      "The hosting selection supports static sites and Node HTTP applications. Choose a matching workload.",
    );
  if (
    dest.provider === "aws" &&
    snapshot.runtimeVersion &&
    dest.kind === "node" &&
    !/^24(?:\.|$)/.test(snapshot.runtimeVersion)
  )
    throw unsupported(
      "Lambda Web Functions require Node.js 24. Update the project's runtime selection.",
    );
  const paths = [snapshot.rootDirectory ?? "", snapshot.outputDirectory ?? ""];
  if (!paths.every(safeReleasePath))
    throw unsupported("Use paths relative to the repository and build output.");
  if (
    dest.kind === "static" &&
    snapshot.hasBuild &&
    (!snapshot.outputDirectory ||
      !snapshot.outputDirectory.split("/").some((part) => part && part !== "."))
  )
    throw unsupported("Choose a dedicated output directory for the static build.");
  if (dest.kind === "node" && !validNodeReleaseEntry(dest.entrypoint))
    throw unsupported("Choose a compiled JavaScript startup file relative to the project root.");
}

export async function executeManagedRelease({
  project,
  dep,
  buildSessionId,
  initialLogs,
  onBuildFinished,
  cancellationSignal,
  recovering,
}: ReleaseExecution) {
  const snapshot = dep.meta as unknown as DeploymentConfigSnapshot;
  const logs = [...initialLogs];
  const logger = new BuildLogger((entry) => {
    entry.message = sanitizeLogText(entry.message);
    if (logs.length < 50_000 || entry.level === "error" || entry.step || entry.phaseTiming)
      logs.push(entry);
    appendLog(dep.id, entry);
  });
  let step: "build" | "deploy" = dep.status === "deploying" ? "deploy" : "build";
  let publishing = false;
  let workerStep = "Confirming Worker triggers";
  let uploaded = snapshot.cloudflareUpload;
  const verificationPending = () =>
    snapshot.cloudflareProgress?.stage === "unverified" ||
    snapshot.cloudflareProgress?.stage === "unconfirmed";
  let published = false;
  const ctx: LifecycleContext = {
    project,
    dep,
    buildSessionId,
    logger,
    persistLogs: () => sanitizeLogsForPersistence(logs),
    provisioned: {},
  };
  try {
    validateManagedRelease(snapshot);
    assertReleaseCanPublish(project);
    const dest = managedDestination(snapshot)!;
    const bound = managedDestination(project);
    const proposed = snapshot.workerChange?.next ?? snapshot.cloudflareRelease;
    const aws = dest.provider === "aws";
    const name = CLOUD_ACCOUNTS[dest.provider].shortName;
    if (
      !bound ||
      !sameManagedDestination(dest, bound) ||
      dep.projectId !== project.id ||
      dep.organizationId !== project.organizationId
    )
      throw unsupported("The release no longer matches this project’s hosting destination.");
    const provider = projectGitProvider(project);
    const checkout = provider.buildCheckout?.bind(provider);
    const owner = snapshot.gitOwner;
    const repo = snapshot.gitRepo;
    const commit = dep.commitSha;
    const matchesSource =
      provider.id === gitProviderDefinition(snapshot.gitProvider)?.id &&
      project.gitOwner === owner &&
      project.gitRepo === repo;
    if (
      step === "build" &&
      (dest.kind !== "compose" ||
        snapshot.composeServices?.some((s) => s.enabled !== false && !!s.build)) &&
      !snapshot.awsBuildId &&
      (!checkout || !matchesSource || !commit || !/^[a-f0-9]{40}$/i.test(commit))
    )
      throw unsupported("Choose a supported repository and a full commit SHA for this build.");
    const { run } = await requireManagedReleaseAccount(dep.organizationId, dest);
    const vars = decryptEnvMap((dep.envVars ?? {}) as Record<string, string>, () => {
      throw unsupported("A deployment variable could not be decrypted.");
    });
    const runtimeSecrets =
      dest.kind === "node" ? await deploymentExternalSecrets(dep, false) : undefined;
    const runtimeEnv =
      runtimeSecrets?.materialize({
        ...envForPhase(vars, snapshot.envPhases, "runtime"),
        ...runtimeSecrets.layer(null, null),
      }) ?? {};
    logger.protectSecrets([...Object.values(vars), ...Object.values(runtimeEnv)]);
    const buildVars = envForPhase(vars, snapshot.envPhases, "build");
    // Check materialized inputs too, including external secrets and repair builds.
    const inherited =
      (snapshot.workerChange?.previous ?? snapshot.cloudflareRelease)?.linkedWorker?.secrets ?? [];
    for (const name of inherited) {
      const manage = snapshot.workerChange?.secretActions?.some(
        (row) => row.name === name && row.action === "manage",
      );
      if (Object.hasOwn(buildVars, name) || Object.hasOwn(runtimeEnv, name) !== !!manage)
        throw unsupported(
          "Set a runtime secret only for names being transferred to OpenShip. Check " + name + ".",
        );
    }
    if (dep.buildDurationMs != null) completeBuildTiming(ctx, dep.buildDurationMs);
    if (step === "build")
      logger.step(
        "build",
        "running",
        aws ? "Starting an on-demand AWS build" : "Building for Cloudflare Workers",
      );
    const measure: NonNullable<ManagedReleaseRequest["onPhaseMeasured"]> = (phase, durationMs) => {
      const label = {
        jobQueue: aws ? "CodeBuild queue" : "Build queue",
        workerProvision: aws ? "CodeBuild worker startup" : "Build container startup",
        artifactUpload: aws ? "Artifact upload to S3" : "Worker upload",
        builderSetup: aws ? "CodeBuild project setup" : "Docker setup",
        sourceCheckout: aws ? "Source checkout in CodeBuild" : "Source checkout",
        installCommand: "Dependency install",
        buildCommand: "Project build command",
        edgePublish: aws ? "CloudFront distribution rollout" : "Workers publication",
        edgeCache: "CloudFront release store",
        certificate: "ACM certificate preparation",
      }[phase];
      logger.log(`${label} · ${(durationMs / 1000).toFixed(1)}s`, "info", {
        phaseTiming: { phase, durationMs },
      });
    };
    const compose =
      dest.kind === "compose"
        ? await awsComposeRequest(project, dep, snapshot, vars, logger)
        : undefined;
    await run({
      ...compose,
      releaseComposeDns: compose ? async (target, aliases) => {
        const { releaseHostingDns } = await import("../dns/hosting-domain-dns");
        await releaseHostingDns(dep.organizationId, project.id, target, aliases);
      } : undefined,
      projectId: project.id,
      deploymentId: dep.id,
      port: snapshot.port,
      cacheSource:
        owner && repo && dep.branch && dep.environment
          ? [provider.id, owner, repo, snapshot.repoUrl ?? "", dep.environment, dep.branch]
          : undefined,
      checkout: async (signal) => {
        if (!matchesSource || !checkout || !owner || !repo || !commit)
          throw unsupported("The project source no longer matches this release.");
        const actor = await resolveOrgOwner(dep.organizationId);
        const grant = await checkout({
          ctx: buildBackgroundContext({
            userId: actor?.userId ?? "",
            organizationId: dep.organizationId,
            label: "managed-release:source",
          }),
          projectId: project.id,
          owner,
          repo,
          commit,
          repoUrl: snapshot.repoUrl,
          installationId: project.installationId,
          signal,
        });
        if (grant.method === "archive") logger.protectSecrets([grant.url]);
        else if (grant.auth) logger.protectSecrets([grant.auth.token]);
        return grant;
      },
      workerChange: snapshot.workerChange,
      workerDomainCount: aws
        ? undefined
        : (snapshot.hostingDomains?.length ?? (snapshot.hostingHostname ? 1 : 0)),
      workerJournal: aws
        ? undefined
        : {
            saved: snapshot.cloudflareProgress,
            async save(next) {
              const { resource, revision, stage } = next;
              if (workerUploadAcknowledged(stage)) uploaded = { resource, revision };
              if (
                !(await repos.deployment.recordWorkerProgress(
                  dep.id,
                  dep.organizationId,
                  snapshot.cloudflareProgress,
                  next,
                ))
              )
                throw new AppError(
                  "Worker deployment ownership changed.",
                  409,
                  "HOSTING_RELEASE_MISMATCH",
                );
              snapshot.cloudflareProgress = next;
              if (uploaded) snapshot.cloudflareUpload = uploaded;
            },
          },
      previousBuildId: snapshot.awsBuildId,
      recovering,
      buildCompleted: step === "deploy" && (!aws || !!snapshot.awsBuildId || !!compose),
      onBuildTiming: (job, start, duration) => {
        if (duration === null) beginBuildTiming(ctx);
        return recordBuildPhase(ctx, start, duration, job || undefined);
      },
      onPhaseMeasured: measure,
      saveBuildId: async (id) => {
        if (!(await repos.deployment.recordAwsBuildId(dep.id, dep.organizationId, id)))
          throw new Error("AWS build ownership changed.");
        snapshot.awsBuildId = id;
      },
      instructions: {
        kind: dest.kind,
        buildSize: snapshot.awsRelease?.buildSize,
        buildCache: snapshot.awsRelease?.buildCache,
        pageCache: snapshot.awsRelease?.pageCache,
        root: snapshot.rootDirectory || ".",
        output: snapshot.outputDirectory || ".",
        stack: snapshot.framework,
        startCommand: snapshot.startCommand,
        install: snapshot.installCommand || "",
        build: snapshot.hasBuild ? snapshot.buildCommand || "" : "",
        entrypoint: dest.entrypoint,
        wranglerEnv: proposed?.wranglerEnv,
        storage: proposed?.storage,
        events: proposed?.events,
      },
      buildEnv: { ...BUILD_ENV_VARS, ...buildVars },
      runtimeEnv,
      signal: cancellationSignal,
      progress: (message) => {
        if (uploaded) workerStep = message;
        logger.log(message);
      },
      publish: async (publishArtifact) =>
        withProjectRuntimeLock(
          project.id,
          async () => {
            const current = await repos.project.findByIdInOrganization(
              project.id,
              dep.organizationId,
            );
            if (!current || current.deletionInProgress)
              throw new Error("The project is being removed.");
            assertReleaseCanPublish(current);
            const live = await findActiveDeployment(current);
            const destination = managedDestination(current);
            if (
              !destination ||
              !sameManagedDestination(dest, destination) ||
              (snapshot.workerChange && snapshot.workerChange.activeId !== live?.id)
            )
              throw new AppError(
                "The active destination changed. Review the Worker again.",
                409,
                "HOSTING_RELEASE_MISMATCH",
              );
            if (live && live.id !== dep.id && live.createdAt > dep.createdAt)
              throw new Error("A newer release is already live.");
            const buildDurationMs = completeBuildTiming(ctx, dep.buildDurationMs);
            await onBuildFinished();
            if (step === "build") {
              // A recovered publisher skips the build. Preserve its measurements before that handoff.
              logger.step("build", "completed", name + " build completed");
              logger.step("deploy", "running", "Publishing release");
              await repos.deployment
                .updateBuildSession(buildSessionId, { logs: ctx.persistLogs() })
                .catch((error) =>
                  reportCaughtError(
                    error,
                    "platform/engine/modules/deployments/managed-release/build-checkpoint",
                  ),
                );
            }
            if (!(await setDeploymentStatus(dep.id, "deploying", { extra: { buildDurationMs } })))
              throw new Error("Deployment was cancelled before publishing.");
            if (step === "deploy") logger.step("deploy", "running", "Resuming publication");
            step = "deploy";
            let domainWarning: string | undefined;
            const routes =
              snapshot.hostingDomains ??
              (snapshot.hostingHostname
                ? [
                    {
                      hostname: snapshot.hostingHostname,
                      dnsCredentialId: snapshot.hostingDnsCredentialId,
                      replacement: snapshot.hostingDnsReplacement,
                    },
                  ]
                : []);
            const reportFailure = (error: unknown) => {
              cancellationSignal.throwIfAborted();
              domainWarning = `Custom domain setup needs attention. ${logger.errorMessage(error)} Finish setup in Domains & Routes.`;
              logger.log(domainWarning, "warn");
            };
            const hosting = routes.length
              ? await import("../projects/hosting-domain-access")
              : undefined;
            const log = (message: string) => logger.log(message);
            const previous = managedReleaseUrls(live);
            const previousAlias = (url: string) =>
              previous && previous.providerUrl === url && previous.primaryUrl !== url
                ? new URL(previous.primaryUrl).hostname
                : null;
            let domainSetup: NonNullable<DeploymentConfigSnapshot["awsPublication"]>["domainSetup"];
            let result: import("@repo/adapters/compute").ManagedPublication;
            let primaryHostname: string | null;
            if (dest.provider === "cloudflare") {
              const rechecking = verificationPending();
              const { setupWarning, ...publication } = await publishArtifact();
              result = publication;
              published = true;
              primaryHostname = previousAlias(result.url);
              if (setupWarning) {
                domainWarning = logger.errorMessage(new Error(setupWarning));
                logger.log(domainWarning, "warn");
              } else if (hosting && rechecking) {
                domainWarning =
                  "Worker verified. Review custom domains in Domains & Routes after read-only recovery.";
                logger.log(domainWarning, "warn");
              } else if (hosting) {
                try {
                  const { adapter } = await hosting.releaseDomains(
                    dep.organizationId,
                    project.id,
                    dest,
                    result.url,
                  );
                  const site = await hosting.attachReleaseDomains(project.id, adapter, {
                    hostnames: routes.map((r) => r.hostname),
                  });
                  if (!site.pending)
                    primaryHostname =
                      routes.find((r) => site.aliases.includes(r.hostname))?.hostname ??
                      primaryHostname;
                  else logger.log("Cloudflare is preparing HTTPS for the custom domain.");
                } catch (error) {
                  reportFailure(error);
                }
              }
            } else {
              const measureCertificate = (ms: number) => measure("certificate", ms);
              const automatic = routes.length > 0 && routes.every((route) => route.dnsCredentialId);
              let initialDomains;
              if (hosting && automatic) {
                try {
                  initialDomains = {
                    hostnames: await Promise.all(
                      routes.map((route) =>
                        hosting.availableHostingHostname(project.id, route.hostname),
                      ),
                    ),
                    writeValidation: releaseDomainValidation(
                      dep.organizationId,
                      routes,
                      log,
                    ),
                    onFailure: reportFailure,
                    measureCertificate,
                  };
                } catch (error) {
                  reportFailure(error);
                }
              }
              publishing = true;
              result = await publishArtifact(initialDomains);
              published = true;
              primaryHostname = previousAlias(result.url);
              const sameDistribution = previous?.providerUrl === result.url;
              const oldSetup = (live?.meta as DeploymentConfigSnapshot | null)?.awsPublication
                ?.domainSetup;
              // A mixed batch may need the user to publish a validation record.
              // Show that record in Domains & Routes without blocking a live release.
              const mixedDns = !automatic && routes.some((route) => route.dnsCredentialId);
              domainSetup =
                sameDistribution || mixedDns
                  ? nextDomainSetup(routes, sameDistribution ? oldSetup : undefined)
                  : undefined;
              if (domainSetup && domainSetup.phase !== "failed") {
                logger.log(
                  "Custom domain setup will continue in Domains & Routes for " +
                    domainSetup.routes.map((r) => r.hostname).join(", "),
                );
              } else if (hosting && !domainWarning && !domainSetup) {
                try {
                  const { adapter } = await hosting.releaseDomains(
                    dep.organizationId,
                    project.id,
                    dest,
                    result.url,
                  );
                  const { configured, failures, failedHostnames } =
                    await configureReleaseDomains(
                      dep.organizationId,
                      project.id,
                      adapter,
                      routes,
                      cancellationSignal,
                      log,
                      measureCertificate,
                    );
                  const primary = awsComposePrimaryDomain(dest.compose, configured);
                  primaryHostname = primary ?? primaryHostname;
                  if (failures.length) {
                    const detail = failures.join(" · ");
                    domainSetup = failedDomainSetup(
                      routes.filter((route) => failedHostnames.includes(route.hostname)),
                      detail,
                      !!primary,
                    );
                    reportFailure(new Error(detail));
                  }
                } catch (error) {
                  reportFailure(error);
                }
              }
              if (domainWarning && !domainSetup)
                domainSetup = failedDomainSetup(routes, domainWarning);
            }
            const url = primaryHostname ? "https://" + primaryHostname : result.url;
            if (url !== result.url)
              logger.log((aws ? "CloudFront" : "Workers") + " address: " + result.url);
            logger.step(
              "deploy",
              "completed",
              result.private ? "Private ECS release is ready" : "Release is available at " + url,
            );
            if (url) logger.log("Release URL: " + url);
            await onSuccess(ctx, {
              url: url || undefined,
              durationMs: buildDurationMs,
              warningMessage: domainWarning,
              metaPatch: {
                ...(aws
                  ? {
                      awsPublication: {
                        ...result,
                        primaryHostname,
                        ...(domainSetup && { domainSetup }),
                      },
                    }
                  : { cloudflarePublication: { ...result, primaryHostname } }),
                ...(domainWarning && { deployWarning: domainWarning }),
              },
            });
            if (ctx.settled === "ready" && domainSetup && domainSetup.phase !== "failed") {
              startHostingDomainVerification(project.id, dep.id);
            }
            return result;
          },
          cancellationSignal,
        ),
    });
  } catch (error) {
    if (ctx.settled && ctx.settled !== "reconciling") throw error;
    // A failed status lookup cannot settle a surviving provider job. Only a
    // definitive negative result (including an absent Worker revision) or a
    // failed publish operation can end recovery. Leave the execution lease
    // open across credential outages, lost connections and post-publish errors.
    const worker = snapshot.deployTarget === "cloudflare";
    const terminal =
      (worker && error instanceof CloudflareApiError && !error.retryable) ||
      (error instanceof AppError &&
        [
          "DEPLOYMENT_INTERRUPTED",
          "MANAGED_BUILD_FAILED",
          "HOSTING_RELEASE_MISMATCH",
          "WORKER_CHANGE_CONFLICT",
          "WORKER_LINK_CONFLICT",
          "WORKER_EVENT_CONFLICT",
          "WORKER_STORAGE_CONFLICT",
          "WORKER_VERIFICATION_DENIED",
          "COMPUTE_OWNERSHIP",
          "WORKER_ROUTING_DISABLED",
        ].includes(error.code ?? ""));
    const uncertain = error instanceof AppError && error.code === "MANAGED_RELEASE_PENDING";
    const retry = (worker && (uploaded || uncertain)) || (recovering && (uncertain || !publishing));
    if (published || (!cancellationSignal.aborted && !terminal && retry)) {
      logger.log(
        verificationPending()
          ? "Worker traffic is unverified. Restore Cloudflare read access. OpenShip will perform one read-only recheck."
          : "Provider confirmation pending. OpenShip will retry this release.",
        "warn",
      );
      reportCaughtError(
        new Error(logger.errorMessage(error)),
        "platform/engine/modules/deployments/managed-release/recovery",
      );
      return;
    }
    if (cancellationSignal.aborted) await onCancelled(ctx, completeBuildTiming(ctx));
    else {
      logger.step(
        step,
        "failed",
        step === "deploy" ? "Release publication failed" : "Release build failed",
      );
      const detail = error instanceof Error ? error.message : "Managed release failed.";
      await onFailure(
        ctx,
        uploaded
          ? "Worker " +
              uploaded.resource +
              " (" +
              uploaded.revision +
              ") was uploaded and may be running. " +
              workerStep +
              " is incomplete. " +
              detail
          : snapshot.cloudflareProgress?.stage === "unconfirmed"
            ? "Cloudflare may already be serving the attempted upload. " + detail
            : detail,
        completeBuildTiming(ctx),
      );
    }
  }
}
