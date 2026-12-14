import { managedReleaseUrls } from "../../lib/managed-release-urls";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { repos } from "@repo/db";
import type { LogEntry } from "@repo/adapters";
import { isHostedTarget, type DeploymentVerification } from "@repo/core";
import * as sessionManager from "./session-manager";
import { loadDeployment, type DeploymentConfigSnapshot } from "./build.service";
import { snapshotToClass } from "./deployment-class";
import { STEP_INDEX, STEP_PROGRESS, progressForStep, recordPhaseTiming } from "./build-steps";
import { isMultiServiceProject } from "./compose/index";
import { serviceKind } from "../../lib/deployable-service";
import { getCloudBuildQueueStatus } from "./cloud-build-queue-status";
import { terminalMessages } from "./terminal-messages";
import { maskServicesEnv } from "../../lib/secret-env";
import { resolveProjectRouteState } from "../domains/project-route.service";
import { hasRetryableBuild } from "./deployment-artifacts";
import { retainedArtifacts } from "./retained-artifacts";
import { sanitizeLogText } from "./build-log-sanitize";

function terminalBuildStatus(status: string): "ready" | "failed" | "cancelled" | undefined {
  switch (status) {
    case "ready":
    case "partial_failure":
    case "reconciling":
    case "no_changes":
      return "ready";
    case "failed":
    case "action_required":
    case "rejected":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

// Read-only build/deploy status projection for the deployment-detail UI + the
// build-status poll. No side effects; derives progress/phase durations from the
// in-memory session (live truth) or the persisted build-session logs (terminal).
export async function getBuildSessionStatus(deploymentId: string) {
  const { dep, project } = await loadDeployment(deploymentId);

  const buildSessionRow = await repos.deployment.findBuildSessionByDeploymentId(deploymentId);

  const memSession = sessionManager.getSession(deploymentId);
  // The deployment outcome wins over a stale session, including when its
  // best-effort log/timing write failed. Memory still supplies live phases.
  // A cancellation can commit between the deployment and session reads. Honor
  // either durable cancellation; an older in-memory phase cannot undo it.
  const terminalStatus = dep.status === "cancelled" || buildSessionRow?.status === "cancelled"
    ? "cancelled"
    : terminalBuildStatus(dep.status) ?? terminalBuildStatus(buildSessionRow?.status ?? "");
  const queue = terminalStatus ? null : await getCloudBuildQueueStatus(project, dep).catch((error) => {
    observeCaughtError(error, "platform/engine/modules/deployments/build-status.service");
    return null;
  });
  const effectiveStatus = queue ? "queued" : terminalStatus ?? memSession?.status ?? buildSessionRow?.status ?? dep.status;
  const isActive =
    queue === null && terminalStatus === undefined &&
    memSession != null && !["ready", "failed", "cancelled"].includes(memSession.status);

  const logEntries = isActive
    ? (memSession?.logs ?? (buildSessionRow?.logs as LogEntry[] | null) ?? [])
    : ((buildSessionRow?.logs as LogEntry[] | null) ?? memSession?.logs ?? []);
  // Filter out step-metadata entries - they drive the progress bar, not the
  // terminal. eventId is the entry's stable `seq` (falling back to the array
  // index for legacy rows persisted before seq existed) so it matches the live
  // SSE ids and survives the ring-buffer trim.
  const terminalEntries = logEntries
    .map((entry, index) => ({ entry, eventId: entry.seq ?? index }))
    .filter(({ entry }) => !(entry.step && entry.stepStatus));
  const snapshot = dep.meta as DeploymentConfigSnapshot | null;
  // Older AWS sessions recorded the failure on the deployment but omitted the terminal line.
  if ((snapshot?.awsRelease || snapshot?.cloudflareRelease) && terminalStatus === "failed" && dep.errorMessage &&
      !terminalEntries.some(({ entry }) => entry.level === "error")) {
    terminalEntries.push({
      entry: { level: "error", message: sanitizeLogText("Error: " + dep.errorMessage),
        timestamp: (buildSessionRow?.finishedAt ?? dep.createdAt).toISOString() },
      eventId: (logEntries.at(-1)?.seq ?? logEntries.length - 1) + 1,
    });
  }
  const logsText = terminalEntries.map(({ entry }) => entry.message).join("\n");
  const structuredLogs = terminalEntries.map(({ entry, eventId }) => ({
    text: entry.message,
    time: entry.timestamp,
    level: entry.level,
    serviceName: entry.serviceName,
    serviceId: entry.serviceId,
    rawData: entry.rawData,
    eventId,
  }));
  // Highest terminal seq the client will have after seeding from this snapshot —
  // it resumes the live stream from here (?since=), so it must be the absolute
  // seq, not an array index.
  const lastEventId = terminalEntries.reduce<number | undefined>(
    (max, { eventId }) => (max === undefined || eventId > max ? eventId : max),
    undefined,
  );

  // Route state is always resolved live from route rows.
  const routeState = await resolveProjectRouteState(project);

  // Resolve the target server's display name (when this deployed to a server),
  // so the detail UI can show "Server · <name>" rather than a raw id.
  //
  // ORG-SCOPED, and it must be: `snapshot.serverId` is CLIENT-SUPPLIED (it arrives in
  // the deploy body, and resolveSnapshotTarget gives that override top priority with no
  // org check), and the deployment row is persisted with it BEFORE the target is
  // validated — so a deploy that fails on "not in this organization" still leaves a row
  // whose meta names a foreign server. An unscoped read here hands that server's name or
  // sshHost back to anyone who can post a deploy: the cross-tenant name oracle the
  // docblock on resolveOrgServer (lib/deployment-runtime.ts) exists to prevent. A
  // foreign id must read as absent, exactly like a deleted one.
  const targetServer = snapshot?.serverId
    ? await repos.server
        .getInOrganization(snapshot.serverId, dep.organizationId)
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-status.service"); return null; })
    : null;

  // Derive step progress from persisted log entries when no active session
  let currentStep = 0;
  let progress = 0;
  if (isActive) {
    // Truly active session - frontend gets live progress via SSE, don't override
    currentStep = undefined as unknown as number;
    progress = undefined as unknown as number;
  } else if (effectiveStatus === "ready") {
    currentStep = 6; // past verification → Ready
    progress = 100;
  } else {
    for (const entry of logEntries) {
      if (entry.step && entry.step in STEP_INDEX) {
        const idx = STEP_INDEX[entry.step];
        if (idx >= currentStep) {
          currentStep = idx;
          progress = progressForStep(entry.step, entry.stepStatus);
        }
      }
    }
    // For failed/cancelled, keep progress where it stopped
  }

  const verification = !terminalStatus && dep.status === "deploying"
    ? (dep.meta as { verification?: DeploymentVerification } | null)?.verification
    : undefined;
  if (verification) {
    currentStep = STEP_INDEX.verify;
    progress = STEP_PROGRESS.verify;
  }

  const phaseDurations: Record<string, number> = {};
  const starts: Record<string, number> = {};
  if (isActive && memSession?.phaseDurations) Object.assign(phaseDurations, memSession.phaseDurations);
  else for (const entry of logEntries) recordPhaseTiming(starts, phaseDurations, entry);

  const [deploymentServices, projectServices] = await Promise.all([
    repos.service.listByDeployment(deploymentId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-status.service"); return []; }),
    repos.service.listByProject(project.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-status.service"); return []; }),
  ]);
  // A terminal outcome can be persisted before the worker's outer finally
  // releases its durable execution lease. Keep the UI's terminal projection,
  // but let SDK callers wait until redeployment and teardown are safe too.
  const completionPending =
    terminalBuildStatus(effectiveStatus) !== undefined
      ? await repos.deployment.hasLiveBuildExecution(dep.id, project.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/build-status.service"); return true; })
      : false;
  const cancellationPending = effectiveStatus === "cancelled" && completionPending;
  const isServiceDeployment =
    snapshot?.serviceDeploymentMode === "services" ||
    (
      snapshot?.serviceDeploymentMode !== "single" &&
      (
        !!snapshot?.composeDeployment ||
        deploymentServices.length > 0 ||
        projectServices.length > 0 ||
        isMultiServiceProject(project)
      )
    );
  const projectType = isServiceDeployment
    ? ("services" as const)
    : snapshot?.runtimeMode === "docker"
      ? ("docker" as const)
      : ("app" as const);

  const composeData =
    projectType === "services"
      ? {
          composeDeployment: snapshot?.composeDeployment ?? null,
          serviceStatuses: deploymentServices.map((service) => ({
            serviceId: service.serviceId,
            status: service.status,
            containerId: service.containerId,
            hostPort: service.hostPort,
            ip: service.ip,
            imageRef: service.imageRef,
          })),
          services: projectServices
            .filter((service) => service.enabled)
            .map((service) => ({
              serviceId: service.id,
              serviceName: service.name,
              image: service.image,
              build: service.build,
            })),
          // Full compose config from the immutable deployment snapshot — the
          // source of truth for editing, and the ONLY place it survives when a
          // deploy failed before its service rows were persisted. Compose-kind
          // only (monorepo sub-apps carry a different shape). The dashboard
          // hydrates config.services from this so "Edit Configuration" shows the
          // real compose wizard even with an empty service table.
          // #336: env masked on output (deploy re-derives / unmask-merges real
          // values on the way back in).
          composeServices: maskServicesEnv(
            (snapshot?.composeServices ?? []).filter((s) => serviceKind(s) === "compose"),
            project.id,
          ),
        }
      : {};

  return {
    success: true,
    deployment_id: dep.id,
    project_id: project.id,
    status: effectiveStatus,
    queue,
    is_active: isActive,
    logs: logsText,
    logEntries: structuredLogs,
    lastEventId,
    config: {
      repo: project.gitRepo,
      owner: project.gitOwner,
      projectName: project.name,
      framework: snapshot?.framework || project.framework,
      branch: dep.branch ?? project.gitBranch,
      // Build/deploy target — shown in Deployment Details. Sourced from the
      // immutable deployment snapshot so a loaded historical deploy is accurate.
      buildStrategy: snapshot?.buildStrategy,
      deployTarget: snapshot?.deployTarget,
      ...(snapshot?.cloudflareRelease && { cloudflareRelease: snapshot.cloudflareRelease }),
      ...(snapshot?.awsRelease && { awsRelease: snapshot.awsRelease }),
      runtimeMode: snapshot?.runtimeMode,
      serverId: snapshot?.serverId,
      serverName: targetServer?.name ?? targetServer?.sshHost ?? null,
      publicEndpoints: routeState.publicEndpoints.map((endpoint) => ({
        id: endpoint.id,
        ...(endpoint.port !== undefined ? { port: String(endpoint.port) } : {}),
        ...(endpoint.targetPath ? { targetPath: endpoint.targetPath } : {}),
        domain: endpoint.domain || "",
        customDomain: endpoint.customDomain || "",
        domainType: endpoint.domainType || "free",
      })),
      buildCommand: snapshot?.buildCommand,
      outputDirectory: snapshot?.outputDirectory,
      installCommand: snapshot?.installCommand,
      runtimeInstallCommand: snapshot?.runtimeInstallCommand,
      startCommand: snapshot?.startCommand,
      rootDirectory: snapshot?.rootDirectory,
      hasServer: snapshot?.hasServer ?? !!snapshot?.startCommand?.trim(),
      // The resolved runtime workload (web/worker/static) so "Edit Configuration"
      // rehydrates a worker as a worker, not as a static site (both carry
      // hasServer=false). Derived from the frozen triple, or the snapshot's own
      // legacy fields for a pre-#538 deployment (#538-B).
      workloadType: snapshotToClass(snapshot ?? {}).workload,
      serviceDeploymentMode: snapshot?.serviceDeploymentMode,
    },
    progress,
    currentStep,
    ...(verification ? { verification } : {}),
    ...(isHostedTarget(snapshot?.deployTarget) && effectiveStatus === "ready" ? { publishedUrl: managedReleaseUrls(dep)?.primaryUrl } : {}),
    phaseDurations,
    deploymentStartedAt: (dep.createdAt ?? buildSessionRow?.createdAt)?.toISOString() ?? null,
    deploymentFinishedAt: terminalStatus ? buildSessionRow?.finishedAt?.toISOString() ?? null : null,
    screenshots: [],
    buildDurationMs: dep.buildDurationMs ?? buildSessionRow?.durationMs ?? null,
    buildStartedAt: snapshot && ("buildPhaseStartedAt" in snapshot || snapshot.awsRelease || snapshot.cloudflareRelease)
      ? snapshot.buildPhaseStartedAt ?? null : buildSessionRow?.startedAt?.toISOString() ?? null,
    // The terminal prose. See `terminalMessages` for why a CANCELLED row's reason
    // is surfaced now, and why the warning keeps its narrower gate. (The warning
    // covers any settled-but-not-failed state — ready / partial_failure /
    // reconciling — so it survives a refresh in a new tab.)
    ...terminalMessages({
      effectiveStatus,
      rowStatus: dep.status,
      errorMessage: dep.errorMessage,
      warning: [
        snapshot?.composeDeployment?.warningMessage || snapshot?.deployWarning,
        snapshot?.routingDnsWarning || (snapshot?.routingDnsPlan && dep.status === "ready" && !completionPending
          ? "DNS setup could not be confirmed. Review the records in Domains & Routes." : undefined),
      ].filter(Boolean).join(" ") || undefined,
    }),
    // Real persisted status (dep.status carries partial_failure; `status` above
    // stays SSE-facing "ready" so the build page still renders as finished) plus
    // the server-backed keep/reject decision so the "Action Required" banner +
    // modal reappear after a refresh, until the user keeps or rejects.
    deploymentStatus: dep.status,
    completionPending,
    canRetryDeployment: !completionPending && hasRetryableBuild(dep) &&
      (await retainedArtifacts(project)).retryableDeploymentId === dep.id,
    cancellationPending,
    decisionPending: snapshot?.composeDeployment?.decision === "pending",
    partial: snapshot?.composeDeployment
      ? {
          total: snapshot.composeDeployment.totalServices,
          successful: snapshot.composeDeployment.successfulServices,
          failed: snapshot.composeDeployment.failedServices,
          failedServiceNames: snapshot.composeDeployment.failedServiceNames ?? [],
        }
      : null,
    previousActiveDeploymentId: snapshot?.previousActiveDeploymentId ?? null,
    // Advisory port-check results + dismissed targets, re-hydrated on refresh so
    // the "wrong port?" modal reappears (unless skipped) after a reload.
    portCheck: snapshot?.portCheck ?? null,
    portCheckSkipped: snapshot?.portCheckSkipped ?? [],
    // A still-open decision prompt (edge 80/443 takeover, port conflict) so a
    // refresh re-shows the modal immediately, before the SSE stream replays it.
    pendingPrompt: isActive ? memSession?.currentPrompt ?? null : null,
    // The persisted classification (migration 0080). This used to be re-derived
    // as `errorMessage.includes("PORT_IN_USE") || includes("EADDRINUSE")`, which
    // matched none of the coded messages — they all read "Port 3000 is already in
    // use by …" — so it fired only for UNclassified failures whose raw process
    // output happened to leak through, and missed every classified one. The code
    // is now on the row, so a reload no longer loses it.
    errorCode: dep.errorCode ?? undefined,
    errorDetails: (dep.errorDetails as Record<string, unknown> | null) ?? undefined,
    projectType,
    ...composeData,
  };
}
