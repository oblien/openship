/**
 * Deployment service - deployment CRUD and runtime operations.
 *
 * Build pipeline logic lives in build.service.ts.
 * SSL operations live in ssl.service.ts.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import { findProjectDeployment } from "../../lib/active-deployment";
import { withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { existsSync, readFileSync } from "node:fs";
import { repos, type Deployment } from "@repo/db";
import { envForPhase, type EnvPhases, NotFoundError, ForbiddenError, deploymentBelongsToProject, type DeploymentHistoryQuery } from "@repo/core";
import type { LogEntry } from "@repo/adapters";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import {
  deploymentContainerIds,
  withDeploymentRuntime,
  type DeploymentMeta,
} from "../../lib/deployment-runtime";
import { assertNotControlPlane, assertNotControlPlaneById, assertResourceInOrg } from "../../lib/resource-access";
import { collectDeploymentManifest, executeCleanup } from "../projects/project-cleanup.service";
import { assertProjectRepositoryAccess } from "../git/provider";
import { maskDeploymentEnv } from "../../lib/secret-env";
import {
  rollback,
  setPin,
  resolveRestorePlan,
  planNeedsRepository,
  diffFrozenEnv,
  type EnvDiff,
  type EnvRestoreStrategy,
  type RestorePlan,
} from "./rollback/index";
import { checkNoActiveBuild } from "./build.service";
import { livePrimaryContainerId } from "../services/service-container";
import { decryptEnvMap } from "../../lib/encryption";
import { mergeServiceDeployEnv } from "./compose/service-env-layers";
import * as sessionManager from "./session-manager";

/**
 * #336: present a deployment to a CLIENT — masks `meta.composeServices[].environment`.
 * This is the single boundary every client-facing return must go through; the
 * raw `getDeployment` (and repos.deployment reads) stay unmasked for the internal
 * mutating callers (delete/rollback/reject/keep) that need the real env. Prefer
 * these over calling `maskDeploymentEnv` ad-hoc at each controller return so a new
 * endpoint has one obvious thing to call instead of a per-site decision to forget.
 */
export function presentDeployment<T extends { meta?: unknown; url?: string | null; status?: string | null } | null | undefined>(dep: T): T {
  const urls = dep?.status === "ready" && managedReleaseUrls(dep);
  return maskDeploymentEnv(urls && dep ? { ...dep, url: urls.primaryUrl } : dep);
}
export const presentDeployments = <T extends { meta?: unknown }>(deps: T[]): T[] =>
  deps.map(d => presentDeployment(d));

/**
 * GitHub access gate for a deployment-scoped action (rollback, reject).
 * Loads the deployment's project and hard-asserts the caller may act on
 * its repo — default-deny for non-owners without a grant. No-op for
 * non-GitHub projects. Org-scope of the deployment is verified first.
 */
export async function assertGitHubAccessForDeployment(
  ctx: RequestContext,
  deploymentId: string,
  organizationId: string,
): Promise<void> {
  const dep = await getDeployment(deploymentId, organizationId);
  const project = await repos.project.findById(dep.projectId);
  if (!project) return;
  await assertProjectRepositoryAccess(ctx, project);
}

export async function listDeployments(
  organizationId: string,
  opts: DeploymentHistoryQuery & { projectId?: string },
) {
  if (opts.projectId) {
    const project = await repos.project.findById(opts.projectId);
    assertResourceInOrg(project, "Project", organizationId, opts.projectId);
    const result = await repos.deployment.listByProject(opts.projectId, opts);
    // Mark which row is currently active so the dashboard can render the
    // "Active" chip + gate the rollback action. The schema columns
    // artifactRetainedAt + pinned flow through ...row automatically.
    const activeId = project.activeDeploymentId;
    return {
      ...result,
      rows: result.rows.map((d) => ({
        ...d,
        isActive: d.id === activeId,
        projectName: project.name,
        iconUrl: project.iconUrl ?? null,
      })),
    };
  }

  // No projectId — list scoped to active org. organizationId is required
  // on every authenticated route (the route-permission middleware
  // ensures it's set before this is reached).
  const result = await repos.deployment.listByOrganization(organizationId, opts);

  const projects = await repos.deployment.listHistoryProjects(organizationId);
  const projectMap = new Map(projects.map((project) => [project.id, project]));

  const enriched = result.rows.map((d) => {
    const proj = projectMap.get(d.projectId);
    return {
      ...d,
      projectName: proj?.name ?? "Unknown",
      isActive: proj?.activeDeploymentId === d.id,
      iconUrl: proj?.iconUrl ?? null,
    };
  });

  return { ...result, rows: enriched, projects: projects.map(({ id, name }) => ({ id, name })) };
}

export async function getDeployment(deploymentId: string, organizationId: string) {
  const dep = await repos.deployment.findById(deploymentId);
  assertResourceInOrg(dep, "Deployment", organizationId, deploymentId);

  // Cross-check the parent project belongs to the same org. This guards
  // against orphaned deployments whose project moved orgs.
  const project = await repos.project.findById(dep.projectId);
  assertResourceInOrg(project, "Deployment", organizationId, deploymentId);

  return dep;
}

// Mutating actions on the self-deployed control plane's deployment are refused by
// the shared policy (`assertNotControlPlane*`, controller-helpers): its row is an
// ADOPT deployment over a host process the CLI supervises, so rollback / restart /
// delete / pin would either be meaningless or detach the live app. Build and
// redeploy are blocked separately, in build.service's triggerDeployment.

export async function deleteDeployment(deploymentId: string, organizationId: string) {
  const dep = await getDeployment(deploymentId, organizationId);
  return withProjectRuntimeLock(dep.projectId, () => deleteDeploymentLocked(deploymentId, organizationId));
}

async function deleteDeploymentLocked(deploymentId: string, organizationId: string) {
  let dep = await getDeployment(deploymentId, organizationId);

  let project = await repos.project.findById(dep.projectId);
  assertNotControlPlane(project);

  if (
    ["queued", "building", "deploying"].includes(dep.status) ||
    (await repos.deployment.hasLiveBuildExecution(dep.id, dep.projectId))
  ) {
    throw new ForbiddenError("Cannot delete a deployment that is in progress. Cancel it first.");
  }
  if (dep.roleHandover && dep.roleHandover.phase !== "complete") {
    const { recoverProjectRoleHandovers } = await import("./role-handover");
    // Explicit deletion also discards a kept candidate. Restore its predecessor
    // safely before dropping the only record of the interrupted handover.
    await recoverProjectRoleHandovers(dep.projectId, { discardDeploymentId: dep.id });
    dep = await getDeployment(deploymentId, organizationId);
    project = await repos.project.findById(dep.projectId);
  }

  // protectRetained: a compose service that didn't change carries its container
  // and image onto later releases, so this release's rows can name artifacts a
  // retained (or the live) release still needs.
  const manifest = await collectDeploymentManifest(dep, project ?? null, {
    protectRetained: true,
  });
  if (manifest.resources.length > 0) {
    await executeCleanup(manifest);
  }

  // Deleting the active release clears the live pointer → project reads draft.
  // We deliberately do NOT auto-point at an older successful deploy: its runtime
  // was stopped when this one went active, so claiming it "live" would be a lie
  // (a 502 masked as healthy). To bring a previous release back up, roll back to
  // it explicitly (restores its runtime). Reject uses the predecessor path for
  // that; a bare delete just detaches.
  if (project && project.activeDeploymentId === deploymentId) {
    await repos.project.setActiveDeployment(project.id, null);
  }

  if (!(await repos.deployment.deleteDeployment(deploymentId))) {
    throw new ForbiddenError("Cannot delete a deployment whose worker is still finishing.");
  }
}

// Thin wrapper around the RollbackOrchestrator. The orchestrator owns
// the policy + the runtime primitive calls; this service just adds the
// per-org ownership check via getDeployment.

export async function rollbackDeployment(ctx: RequestContext, deploymentId: string) {
  // Existence + org-scope check (throws if deployment isn't in this org).
  const dep = await getDeployment(deploymentId, ctx.organizationId);
  await assertNotControlPlaneById(dep.projectId);
  await rollback(ctx, deploymentId);
  // Return the post-rollback deployment row (now with any updated container id).
  return (await repos.deployment.findById(dep.id)) ?? dep;
}

/**
 * How a rollback to this deployment WOULD run — instant from the retained
 * artifact, or a rebuild from its commit. Read-only.
 *
 * Serves the confirm dialog's copy and the controller's GitHub-access gate from
 * the same resolution the executor uses, so the three can't disagree.
 */
export async function previewRestore(deploymentId: string, organizationId: string) {
  const dep = await getDeployment(deploymentId, organizationId);
  await assertNotControlPlaneById(dep.projectId);
  const { target, project, plan } = await resolveRestorePlan(deploymentId);
  const consequences =
    plan.mode === "ineligible"
      ? { env: undefined, untouchedServices: [] as string[] }
      : await describeRestoreConsequences(target, project, plan.mode);
  return {
    mode: plan.mode,
    /** True when the restore needs the repo (clone + token + GitHub access). */
    needsRepository: planNeedsRepository(plan),
    /** Services that will rebuild because their image is gone (empty = fully instant). */
    rebuildServices: plan.mode === "redeploy-pinned" ? plan.rebuildServices : [],
    /** Which env keys the frozen snapshot would change. Keys only, never values. */
    env: consequences.env,
    /** Services that exist today but not in this release — left running, untouched. */
    untouchedServices: consequences.untouchedServices,
    ...(plan.mode === "ineligible" ? { code: plan.code, reason: plan.message } : {}),
  };
}

/**
 * The two things a rollback does that aren't visible from the release itself:
 * it replays that release's env over today's, and it leaves services added since
 * running. Both are read-only derivations, resolved here so the confirm dialog
 * and any future caller (CLI, MCP) agree.
 *
 * Never throws: a preview that fails is a dialog that can't open, and neither
 * half is load-bearing for the rollback itself.
 */
async function describeRestoreConsequences(
  target: Deployment,
  project: NonNullable<Awaited<ReturnType<typeof repos.project.findById>>>,
  mode: RestorePlan["mode"],
): Promise<{ env?: EnvDiff; untouchedServices: string[] }> {
  try {
    const snapshot = (target.meta ?? {}) as {
      composeServices?: Array<{ name?: string }>;
      serviceDeploymentMode?: "services" | "single";
      targetServiceIds?: string[];
      envPhases?: EnvPhases;
    };
    const liveServiceRows = await repos.service.listByProject(project.id);

    // Frozen list absent (rows predating the snapshot) → we can't say which
    // services are new, and claiming "none" would be a promise we can't keep.
    const frozenNames = snapshot.composeServices
      ? new Set(snapshot.composeServices.map((s) => s.name).filter((n): n is string => !!n))
      : null;
    const untouchedServices = frozenNames
      ? liveServiceRows.map((s) => s.name).filter((name) => !frozenNames.has(name))
      : [];

    // Which pipeline the replay lands in decides what happens to keys added
    // since: compose layers the snapshot over them, single-app uses it verbatim.
    // Mirrors `resolveServicePipelineMode`'s single-app gate.
    const singleApp =
      snapshot.serviceDeploymentMode === "single" && !(snapshot.targetServiceIds?.length ?? 0);
    const strategy: EnvRestoreStrategy =
      mode === "unit-swap"
        ? "unchanged"
        : singleApp || liveServiceRows.length === 0
          ? "replace"
          : "overlay";

    const frozen = decryptEnvMap(envForPhase((target.envVars ?? {}) as Record<string, string>, snapshot.envPhases, "runtime"));
    const liveRows = await repos.project.listEnvVars(project.id, target.environment);
    const liveProject = decryptEnvMap(
      Object.fromEntries(
        liveRows.filter((r) => r.serviceId === null && r.phase !== "build").map((r) => [r.key, r.value] as const),
      ),
    );
    const rowsByService = new Map<string, Record<string, string>>();
    for (const row of liveRows) {
      if (!row.serviceId) continue;
      const bucket = rowsByService.get(row.serviceId) ?? {};
      bucket[row.key] = row.value;
      rowsByService.set(row.serviceId, bucket);
    }

    const liveServices = liveServiceRows.map((svc) => {
      const resolved = mergeServiceDeployEnv(
        {
          project: liveProject,
          frozen: {},
          inline: svc.environment ?? {},
          templateKeys: svc.advanced?.environmentTemplateKeys,
          service: decryptEnvMap(rowsByService.get(svc.id) ?? {}),
        },
        false,
      );
      // Keep only service-owned values for scope diagnostics. A Compose
      // passthrough that consumes a project value is not a service override.
      const overriddenProjectKeys = new Set(resolved.overriddenProjectKeys);
      const overrides = Object.fromEntries(
        Object.entries(resolved.env).filter(
          ([key]) => overriddenProjectKeys.has(key) || !Object.hasOwn(liveProject, key),
        ),
      );
      return { name: svc.name, overrides };
    });

    return {
      env: diffFrozenEnv({ frozen, liveProject, liveServices, strategy }),
      untouchedServices,
    };
  } catch (err) {
    errorDiagnostics.warn("platform/engine/modules/deployments/deployment.service",
      `[rollback] restore preview for ${target.id} could not describe its consequences: ${
        err instanceof Error ? err.message : String(err)
      }`, err,
    );
    return { untouchedServices: [] };
  }
}

export async function setDeploymentPin(
  deploymentId: string,
  organizationId: string,
  pinned: boolean,
) {
  const dep = await getDeployment(deploymentId, organizationId);
  await assertNotControlPlaneById(dep.projectId);
  await setPin(deploymentId, pinned);
  return (await repos.deployment.findById(dep.id)) ?? dep;
}

export async function rejectDeployment(ctx: RequestContext, deploymentId: string) {
  const dep = await getDeployment(deploymentId, ctx.organizationId);

  // Reject targets a FINISHED deploy: a fully-ready one, or a partial-failure
  // compose deploy (the case that surfaces the "N of M services failed —
  // reject?" prompt). Anything still in flight must be cancelled first.
  if (dep.status !== "ready" && dep.status !== "partial_failure") {
    throw new ForbiddenError("Can only reject a completed deployment");
  }

  const project = await repos.project.findById(dep.projectId);
  if (!project || !deploymentBelongsToProject(project, dep)) {
    throw new NotFoundError("Project", dep.projectId);
  }

  const meta = (dep.meta as { previousActiveDeploymentId?: string } | null) ?? null;
  const previousDeploymentId = meta?.previousActiveDeploymentId;
  // Imported/old metadata is not authority to restore another project. Refuse
  // before restoring or tearing down anything when the predecessor is invalid.
  if (previousDeploymentId && (
    typeof previousDeploymentId !== "string" ||
    previousDeploymentId === deploymentId ||
    !await findProjectDeployment(project, previousDeploymentId)
  )) {
    throw new NotFoundError("Previous deployment for project", project.id);
  }

  // Reject both restores a release AND destroys one, so it must not start while
  // another deploy on this project is in flight — that deploy's containers are
  // not yet on any deployment row, so no keep set can see them. The rollback
  // below re-checks this, but only when there IS a predecessor; a reject with
  // none would otherwise tear down runtime under a running build.
  await checkNoActiveBuild(project.id);

  // Restore the deployment this one replaced (if any) as the active/finalized
  // one — same as before.
  if (previousDeploymentId && previousDeploymentId !== deploymentId) {
    await rollbackDeployment(ctx, previousDeploymentId);
  }

  // Tear down THIS deployment's runtime resources (containers/routes). We
  // deliberately do NOT delete the deployment row or its build_session:
  // "reject" means "don't finalize this deploy", not "erase it". Keeping the
  // record + logs is the whole point — the failure has to stay inspectable in
  // the project's deployment history.
  //
  // The restore above only ENQUEUES a deploy, so `project.activeDeploymentId`
  // may still name THIS deployment — hence `alsoProtectDeploymentId`, which is
  // what stops the manifest from listing the predecessor's live container and
  // the images the restore is about to reuse. Collected here rather than earlier
  // so it reads the DB after the restore was requested.
  const manifest = await collectDeploymentManifest(dep, project, {
    protectRetained: true,
    alsoProtectDeploymentId: previousDeploymentId,
  });
  if (manifest.resources.length > 0) {
    await executeCleanup(manifest);
  }

  // With no recorded predecessor there's nothing to restore, so clear the live
  // pointer (→ draft). A redeploy over an active project always records a
  // predecessor (handled above, which restores that release AND its runtime),
  // so this only fires when rejecting a first/only deploy — where draft is the
  // honest state. We don't point at an older deploy whose runtime is stopped.
  if (!previousDeploymentId && project.activeDeploymentId === deploymentId) {
    await repos.project.setActiveDeployment(project.id, null);
  }

  // Terminal "rejected" status — record and logs preserved. Also stamp the
  // compose decision so a directly-opened rejected deploy never re-reads as
  // "Action Required" (build-status derives decisionPending from meta). Mirrors
  // keepDeployment, which writes decision:"kept".
  const rejectMeta = (dep.meta as Record<string, unknown> | null) ?? {};
  const rejectedCompose = rejectMeta.composeDeployment as Record<string, unknown> | undefined;
  await repos.deployment.updateStatus(
    deploymentId,
    "rejected",
    rejectedCompose
      ? { meta: { ...rejectMeta, composeDeployment: { ...rejectedCompose, decision: "rejected" } } }
      : undefined,
  );
  sessionManager.clearDecisionPending(deploymentId);

  return {
    success: true,
    restoredDeploymentId: previousDeploymentId ?? null,
  };
}

/**
 * Keep (confirm) a partial-failure deploy that is awaiting a decision. The
 * succeeded services are already live in-place; "keep" just clears the pending
 * marker so the deploy stops reading as "Action Required" and settles as a
 * kept partial. Idempotent — re-keeping an already-resolved deploy is a no-op.
 */
export async function keepDeployment(deploymentId: string, organizationId: string) {
  const dep = await getDeployment(deploymentId, organizationId);

  if (dep.status !== "partial_failure") {
    throw new ForbiddenError("Only a deployment awaiting a decision can be kept");
  }

  const meta = (dep.meta as Record<string, unknown> | null) ?? {};
  const existingCompose = (meta.composeDeployment as Record<string, unknown> | undefined) ?? {};
  if (existingCompose.decision === "pending") {
    await repos.deployment.updateStatus(deploymentId, "partial_failure", {
      meta: { ...meta, composeDeployment: { ...existingCompose, decision: "kept" } },
    });
  }
  sessionManager.clearDecisionPending(deploymentId);

  // Normally onSuccess already advanced the pointer to this release; ensure it
  // (the kept partial is the live one now).
  const project = await repos.project.findById(dep.projectId);
  if (project && project.activeDeploymentId !== deploymentId) {
    await repos.project.setActiveDeployment(project.id, deploymentId);
  }

  return {
    success: true,
    deployment: (await repos.deployment.findById(deploymentId)) ?? dep,
  };
}

/**
 * Dismiss a port-check advisory. Appends `target` (the exposed port for a
 * single-app, or the service id for a compose service) to `meta.portCheckSkipped`
 * so the dashboard won't re-raise that advisory after a refresh. Advisory-only —
 * never changes deployment status.
 */
export async function skipPortCheck(
  deploymentId: string,
  organizationId: string,
  target: number | string,
) {
  await getDeployment(deploymentId, organizationId);
  await repos.deployment.skipPortCheck(deploymentId, target);
  return { success: true };
}

/**
 * Tail the control plane's own process log (tee'd by `openship up` to
 * OPENSHIP_INSTANCE_LOG). The self-app is an adopt deployment with no container,
 * so its "runtime logs" ARE the running instance's stdout/stderr. Empty when the
 * env var is unset (e.g. foreground `up` with no tee, or non-CLI deploy).
 */
function readInstanceLog(tail?: number): LogEntry[] {
  const path = process.env.OPENSHIP_INSTANCE_LOG;
  if (!path || !existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/deployment.service");
    return [];
  }
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const n = tail && tail > 0 ? tail : 500;
  return lines.slice(-n).map((message) => {
    const level: LogEntry["level"] = /error|exception|fatal/i.test(message)
      ? "error"
      : /warn/i.test(message)
        ? "warn"
        : "info";
    return { timestamp: "", message, level };
  });
}

/**
 * Lines `openship logs` actually prints. The CLI writes each message as stored,
 * and appends one "\n" only when the message does not already end with one.
 * That final newline terminates the last line; it is not another blank line.
 * "\r\n" counts as a single break so a cut keeps the remaining CRLF bytes.
 */
function renderedLogLineCount(message: string): number {
  let breaks = 0;
  for (let i = 0; i < message.length; i++) {
    if (message.charCodeAt(i) === 10) breaks++;
  }
  return message.endsWith("\n") ? breaks : breaks + 1;
}

/** Drop the first `drop` rendered lines. The remainder keeps its original bytes. */
function dropRenderedLogLines(message: string, drop: number): string {
  if (drop <= 0) return message;
  let seen = 0;
  for (let i = 0; i < message.length; i++) {
    if (message.charCodeAt(i) !== 10) continue;
    seen++;
    if (seen === drop) return message.slice(i + 1);
  }
  return "";
}

/**
 * Last `tail` rendered lines of a stored snapshot, oldest first.
 * A missing or non-positive tail returns the snapshot unchanged. Entries before
 * the window are omitted whole; only the first kept entry is copied, and only
 * when its message has to be shortened. The stored array and its entries stay
 * as they were.
 */
function tailStoredLogSnapshot(logs: LogEntry[], tail?: number): LogEntry[] {
  if (typeof tail !== "number" || !Number.isInteger(tail) || tail <= 0) return logs;

  let budget = tail;
  const kept: LogEntry[] = [];
  for (let i = logs.length - 1; i >= 0; i--) {
    const entry = logs[i]!;
    const message = entry.message ?? "";
    const count = renderedLogLineCount(message);
    if (count <= budget) {
      kept.push(entry);
      budget -= count;
      if (budget === 0) {
        kept.reverse();
        return kept;
      }
      continue;
    }
    const cut = dropRenderedLogLines(message, count - budget);
    if (cut !== "") kept.push(cut === message ? entry : { ...entry, message: cut });
    kept.reverse();
    return kept;
  }
  return logs;
}

export async function getDeploymentLogs(
  deploymentId: string,
  organizationId: string,
  tail?: number,
) {
  const dep = await getDeployment(deploymentId, organizationId);

  // Self-app adopt deployment: no container — its logs are the control plane's
  // own process output (OPENSHIP_INSTANCE_LOG), not a build session / container.
  if ((dep.meta as DeploymentMeta | null)?.adopt) {
    return readInstanceLog(tail);
  }

  // Keyed by deploymentId — findBuildSession filters by the build-session id and
  // would always miss here (returning [] then falling back to container logs).
  const buildSessions = await repos.deployment.findBuildSessionByDeploymentId(deploymentId);
  if (buildSessions?.logs) {
    const logs = buildSessions.logs as LogEntry[];
    return Array.isArray(logs) ? tailStoredLogSnapshot(logs, tail) : logs;
  }

  if (dep.containerId) {
    return withDeploymentRuntime(dep, async (runtime) => {
      // Live, and the PRIMARY service on a compose release — `dep.containerId` is
      // one service in dependency order, i.e. the database (#498).
      const containerId = await livePrimaryContainerId(runtime, dep);
      if (!containerId) throw new ForbiddenError("Deployment has no container");
      return runtime.getRuntimeLogs(containerId, tail);
    });
  }

  return [];
}

export async function restartDeployment(deploymentId: string, organizationId: string) {
  const dep = await getDeployment(deploymentId, organizationId);
  await assertNotControlPlaneById(dep.projectId);

  if (dep.status !== "ready") {
    throw new ForbiddenError("Can only restart a running deployment");
  }
  const containerIds = await deploymentContainerIds(dep);
  if (containerIds.length === 0) {
    throw new ForbiddenError("Deployment has no container");
  }

  await withDeploymentRuntime(dep, async (runtime) => {
    for (const containerId of containerIds) {
      await runtime.restart(containerId);
    }
  });

  return dep;
}

export async function getContainerInfo(deploymentId: string, organizationId: string) {
  const dep = await getDeployment(deploymentId, organizationId);
  if (!dep.containerId) {
    throw new ForbiddenError("Deployment has no container");
  }
  return withDeploymentRuntime(dep, async (runtime) => {
    const containerId = await livePrimaryContainerId(runtime, dep);
    if (!containerId) throw new ForbiddenError("Deployment has no container");
    return runtime.getContainerInfo(containerId);
  });
}

/**
 * Usage for ONE deployment's own container.
 *
 * Deliberately single-container, and NOT the project-level collector in
 * modules/monitoring/project-usage.ts: that one answers "what is this project's
 * whole stack using right now", this one answers "what is this specific
 * deployment's container using" — a different question, reachable for a
 * non-active deployment.
 *
 * Read-only resolver, same reason as getContainerInfo above: a full platform runs
 * `detectOpenRestyPaths` and the edge-Lua self-heal inside the provision lock,
 * which is not something a status read should contend on.
 */
export async function getContainerUsage(deploymentId: string, organizationId: string) {
  const dep = await getDeployment(deploymentId, organizationId);
  if (!dep.containerId) {
    throw new ForbiddenError("Deployment has no container");
  }
  return withDeploymentRuntime(dep, async (runtime) => {
    const containerId = await livePrimaryContainerId(runtime, dep);
    if (!containerId) throw new ForbiddenError("Deployment has no container");
    return runtime.getUsage(containerId);
  });
}

export async function getBuildLogs(deploymentId: string, organizationId: string) {
  await getDeployment(deploymentId, organizationId);

  const buildSession = await repos.deployment.findBuildSessionByDeploymentId(deploymentId);
  if (!buildSession?.logs) {
    return [];
  }
  return buildSession.logs as LogEntry[];
}
