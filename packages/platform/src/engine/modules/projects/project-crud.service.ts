import type { WorkerLinkCheck } from "../compute/cloudflare/ownership";
import {
  type ManagedAppBuildInput,
  managedAppBuildIssue,
  workerBuildMessages,
  cloudflareFrameworkIssue,
  validateWorkerStorage,
  managedDestination,
  sameManagedDestination,
  awsDestinationReady,
  awsComposeRoutes,
} from "@repo/core";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import { isCustomerServer } from "../billing/management.service";
import { attachedProviderAccount } from "../system/server-view";
import { serverWritePermission } from "../../../authorization";
/**
 * Project CRUD service - create, read, update, list, ensure.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { activeDeploymentForProject, findActiveDeployment, listActiveServiceDeployments } from "@repo/platform/engine/lib/active-deployment";
import {
  repos,
  type Deployment,
  type DockerMigrationRunSummary,
  type NewProject,
  type Project,
  type Server,
  type Service,
  type ServiceDeployment,
} from "@repo/db";
import {
  DEFAULT_GIT_PROVIDER,
  isImageUrl,
  slugify,
  slugifyProjectName,
  matchesProjectRepository,
  normalizeProjectRootDirectory,
  runtimeProjectUpdate,
  isAwsBuildSize,
  supportsAwsBuildMachine,
  assertRuntimeVersionTarget,
  AppError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  ValidationError,
  SYSTEM,
  safeErrorMessage,
  compareSemver,
  compareCommitSha,
  isReleaseProvider,
  releaseArtifactKind,
  renderReleaseImage,
  RELEASE_VERSION_PATTERN,
  validateReleaseRepository,
  validateReleaseVersionUrl,
  isBehind,
  digestSha,
  GITHUB_REPO,
  gitRepositoryUrl,
  normalizeRollbackWindow,
  normalizeAliasStrict,
  aliasConflictsWithSiblings,
  normalizeFramework,
  isServicesFramework,
  missingBuildCommands,
  resolveWorkload,
  resolveGitHubDeploymentChecks,
  toWorkloadType,
  parseOpenshipConfig,
  type ReleaseSource,
  type UpdatableIdentity,
  providerProject,
  type WorkloadType,
  type ProductionMode,
} from "@repo/core";
import type { ResourceConfig } from "@repo/adapters";
import { encodeResources } from "../../lib/resources";
import {
  resolveLatestVersion,
  resolveLatestReleaseTag,
  readApiVersion,
} from "../../lib/release-resolver";
import { resolveLatestImageDigest } from "../../lib/image-registry";
import { env } from "../../config/index";
import { assertResourceInOrg } from "../../lib/resource-access";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import { getGitProvider, hasProjectRepository, gitRepository, projectGitProvider, projectRepository } from "../git/provider";
import type { GitWebhookStrategy } from "../git/capabilities";
import { compareForRouting, planCommitChanges } from "../deployments/smart-route";
import { resolveProjectChangeImpact } from "../git/project-change-impact";
import { findSharedWebhookId } from "./project-git-webhook";
import {
  deriveNextProjectRouteState,
  listProjectRouteRows,
  persistProjectRouteState,
  prepareProjectRouteState,
  reapplyProjectLiveRoutes,
  resolveProjectRouteState,
  syncProjectRouteState,
  type ProjectRouteState,
} from "../domains/project-route.service";
import { applyProjectRouting } from "../domains/routing-apply.service";
import { markRoutingWarning, syncProjectManagedEdge } from "./project-runtime.service";
import { normalizeStoredPublicEndpoints, publicEndpointHostname } from "../../lib/public-endpoints";
import { resolveDeploymentEnvironment } from "../deployments/deployment-environment";
import { projectToClass, type ProjectClassInput } from "../deployments/deployment-class";
import {
  hasComposeFileSource,
  isMultiServiceProject,
} from "../deployments/compose/project-services";
import { isMaterializedAppRow } from "../services/materialized-app-row";
import { assertFreeEndpointsAllowed, composeEndpointChanges } from "../../lib/free-domain-guard";
import { assertCloudProjectQuota, type ProjectPlacement } from "../../lib/plan-guard";
import { assertValidCustomDomains, customHostnamesOf } from "../../lib/custom-domain-guard";
import { hasMaskedValue, unmaskBuildArgs, unmaskEnv } from "../../lib/secret-env";
import { assertArtifactProject, assertArtifactTarget, projectUploadSession, selectedArtifact } from "../deployments/uploaded-source";
import type { FolderSession } from "./folder/session-store";
import type {
  TCreateProjectBody,
  TCreateProjectEnvironmentBody,
  TEnsureProjectBody,
  TUpdateProjectBody,
  TSetReleaseSourceBody,
} from "@repo/contracts";
import { UpdateProjectBody } from "@repo/contracts";
import { canProxyProjectWebhooks, ensureProjectWebhook } from "./project-webhook-route";
import { readDeployMeta, resolveProjectDeployTarget } from "./project-deploy-target";
import { assertDestinationRoutingCapabilities, assertProjectRoutingCapabilities } from "./project-routing-capabilities";
import { staticUploadProjectError, withLiveProjectRuntimeMutation, withProjectRuntimeLock } from "../../lib/project-runtime-lock";
import { requireOrgServer } from "../../lib/server-target";
import { resolveCloudProjectServer, requireCloudWorkspace } from "../../lib/cloud-workspace-scope";
export { resolveProjectDeployTarget } from "./project-deploy-target";

function normalizeFrameworkEdit(value: unknown) {
  if (value !== null && typeof value !== "string")
    throw new ValidationError("Choose a valid framework.");
  return normalizeFramework(value);
}

function assertWorkerBuild(
  project: ProjectClassInput & Omit<ManagedAppBuildInput, "source" | "build">,
) {
  const classification = projectToClass({
    ...project,
    gitProvider: project.gitProvider ?? DEFAULT_GIT_PROVIDER,
  });
  const issue = managedAppBuildIssue({ ...project, ...classification });
  if (issue) throw new ValidationError(workerBuildMessages[issue]);
}

/**
 * Reject explicitly blank required commands before saving the rest of an edit.
 * Unrelated edits to an incomplete draft remain possible. Service-first projects
 * validate their own recipes at deployment; adding a sidecar does not exempt the app.
 */
async function assertProjectBuildUpdate(
  project: Project,
  changes: Record<string, unknown>,
  incomingCommandOwner?: "project" | "services",
) {
  const next = { ...project, ...changes };
  const framework = normalizeFramework(next.framework);
  if (next.cloudflareRelease || framework === "cloudflare-worker") {
    const issue = cloudflareFrameworkIssue(
      next.cloudflareRelease,
      framework,
      projectToClass(next).workload,
    );
    if (issue) throw new ValidationError(issue);
    // The Worker builder bundles the handler without a server start command.
    if (framework === "cloudflare-worker") {
      assertWorkerBuild(next);
      return;
    }
  }
  if (changes.installCommand === undefined && changes.startCommand === undefined) return;
  if (incomingCommandOwner === "services" || isMultiServiceProject(next)) return;
  const missing = missingBuildCommands({
    ...next,
    ...projectToClass(next),
    hasBuild: next.hasBuild ?? true,
  }).filter((field) => changes[field] !== undefined);
  if (!missing.length) return;
  // An authoritative incoming app list replaces the saved monorepo topology.
  if (incomingCommandOwner === undefined) {
    const services = await repos.service.listByProject(project.id);
    if (
      services.some(
        (service) =>
          service.enabled !== false &&
          service.kind === "monorepo" &&
          !isMaterializedAppRow(project, service),
      )
    ) return;
  }
  const fields = missing.map((field) =>
    field === "installCommand" ? "Install command" : "Start command",
  );
  throw new ValidationError(
    `${fields.join(" and ")} cannot be empty for this build configuration. Enter the required commands in Configuration before saving.`,
  );
}

/** A retention edit and its cleanup share the admission lock. A concurrent
 * increase/pin must not race a sweep operating on the previous policy. */
async function persistProjectFields(
  projectId: string,
  update: Record<string, unknown>,
  workerDraft?: NonNullable<Project["cloudflareRelease"]>,
) {
  const save = async () => {
    if ("routingConfig" in update) {
      // Source/wizard/proxy edits do not own maintenance intent. Read under the
      // same lock as the pages writer so a stale form cannot turn it off.
      const current = await repos.project.findById(projectId);
      if (current?.routingConfig?.edgePages)
        update.routingConfig = { ...(update.routingConfig as object | null), edgePages: current.routingConfig.edgePages };
    }
    if (workerDraft) await repos.project.update(projectId, update, workerDraft);
    else await repos.project.update(projectId, update);
    if (update.rollbackWindow !== undefined) {
      const { reconcileProjectRetentionSafe } = await import("../deployments/rollback/rollback-orchestrator");
      await reconcileProjectRetentionSafe(projectId);
    }
  };
  return update.rollbackWindow !== undefined || "routingConfig" in update ? withProjectRuntimeLock(projectId, save) : save();
}

/**
 * Mass-assignment allow-list for PATCH /projects/:id — the exact set of
 * client-editable fields (the UpdateProjectBody schema surface). The request
 * body is only TYPE-cast (no runtime validation), so `updateProject` MUST build
 * its DB patch from this list and never spread the raw body — otherwise a
 * project:write caller could set internal state columns (activeDeploymentId,
 * organizationId, …). Derived columns (slug, gitUrl) are set explicitly, not here.
 */
const PROJECT_UPDATE_KEYS = Object.keys(UpdateProjectBody.properties);

/**
 * Repo-IDENTITY columns the generic updateProject must NOT set — only the
 * validated linker (POST /git/link → linkProjectRepo) may repoint a project's
 * repo, with branch/installation/webhook validation + sibling fan-out. A raw
 * PATCH of these would be an unvalidated cross-repo repoint. gitBranch is
 * intentionally excluded (stays editable, parity with setBranch); gitUrl is
 * derived by the linker and never set via PATCH.
 */
const GIT_SOURCE_IDENTITY_KEYS = new Set([
  "gitProvider",
  "gitOwner",
  "gitRepo",
  "installationId",
  "releaseSource",
]);

/**
 * The project's INFRASTRUCTURE identity — settable at creation, immutable after.
 * `slug` names the `openship-<slug>` network, the `openship-<slug>-<svc>`
 * containers, the `openship-<slug>-<vol>` named volumes, and the monorepo app row
 * (matched by `service.name === project.slug`). Repointing it via PATCH renamed
 * nothing on the host: the live containers kept the old name while the next deploy
 * recreated them under the new slug against EMPTY volumes, and the free
 * `<slug>.opsh.io` hostname moved out from under the running app. It had no caller
 * and no collision check. Creation still accepts an explicit slug
 * (CreateProjectBody/EnsureProjectBody, both guarded); the free hostname is edited
 * on its own terms in the Domains tab.
 */
const PROJECT_IDENTITY_KEYS = new Set(["slug"]);

/** Derived from the route validator so the accepted fields can't drift from it. */
type EnsureProjectBody = TEnsureProjectBody;

/** One entry of the ensure body's `services` — the compose row shape on the wire. */
type ParsedComposeServiceInput = NonNullable<EnsureProjectBody["services"]>[number];

// ─── Helpers ─────────────────────────────────────────────────────────────────

// The attention predicates live in a dependency-free leaf module so the
// pending-actions aggregator can share them without importing this file's graph.
// Imported (this file calls one below) AND re-exported, because the
// project.service barrel is the established import surface for callers.
import { deploymentIsBlocked, deploymentRoutingUnsynced } from "./deployment-flags";
export { deploymentIsBlocked, deploymentRoutingUnsynced };

// Same reason: the run→payload projection is an allowlist that must be readable and
// testable without this file's graph. See the module doc for what it deliberately drops.
import { readActiveMigration } from "./active-migration";
import { loadProjectRuntimeHealth } from "./project-runtime-health";

/**
 * Is a live migration even POSSIBLE for a project on this instance?
 *
 * Every migration route is `localOnly` — a run SSHes into the operator's own box — so on the
 * cloud control plane no project can have one, and the lookup below would be a query per
 * project read that is guaranteed to answer nothing. The hottest read in the product is the
 * SaaS home page, so it doesn't pay for a self-hosted feature.
 */
const MIGRATIONS_POSSIBLE = !env.CLOUD_MODE;

/**
 * The live migration for one project, and never a reason a project read fails.
 *
 * try/catch, not `.catch()`: the promise chain only covers a rejection, and the first way this
 * broke was a SYNCHRONOUS throw — a caller whose `repos` didn't have the run repo at all, where
 * the property access blew up before there was a promise to reject. A project's page must load
 * for the operator to reach anything, including the migration panel itself, so a status
 * annotation is never allowed to take it down. Logged rather than swallowed silently: a project
 * reading "not migrating" while it is being moved is the wrong answer to have no trace of.
 */
async function loadActiveMigration(projectId: string) {
  if (!MIGRATIONS_POSSIBLE) return null;
  try {
    return readActiveMigration(await repos.dockerMigrationRun.findActiveForProject(projectId));
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/projects/project-crud.service", `[projects] active-migration lookup failed for ${projectId}:`, err);
    return null;
  }
}

/** {@link loadActiveMigration} for a whole list — ONE statement for N projects, same rules. */
async function loadActiveMigrations(
  projectIds: string[],
): Promise<Map<string, DockerMigrationRunSummary>> {
  if (!MIGRATIONS_POSSIBLE) return new Map();
  try {
    return await repos.dockerMigrationRun.findActiveForProjects(projectIds);
  } catch (err) {
    errorDiagnostics.error("platform/engine/modules/projects/project-crud.service", "[projects] batched active-migration lookup failed:", err);
    return new Map();
  }
}

/** The live release's human version + state, surfaced on project cards so the
 *  UI can show "which v is live" and flag a partial deploy that is still
 *  awaiting the operator's keep/reject decision (`awaitingDecision`). Derived
 *  from the active deployment row (already fetched by the enrich callers). */
function readActiveDeploymentSummary(dep: Deployment | null | undefined, link: Project["providerImport"]): {
  providerUrl?: string;
  primaryUrl?: string;
  activeVersion: number | null;
  activeDeploymentStatus: string | null;
  awaitingDecision: boolean;
  routingUnsynced: boolean;
  routingWarning: string | null;
} {
  const meta = (dep?.meta ?? null) as {
    composeDeployment?: { decision?: string };
    edgeUnsynced?: boolean;
    deployWarning?: string;
  } | null;
  return {
    ...(link ? { providerUrl: providerProject(link)?.providerUrl } : managedReleaseUrls(dep)),
    activeVersion: dep?.version ?? null,
    activeDeploymentStatus: dep?.status ?? null,
    awaitingDecision: meta?.composeDeployment?.decision === "pending",
    // Live, but the routes in front of it didn't sync — surfaced as "Action Required" with a
    // Retry routing action (see routing/retry).
    routingUnsynced: deploymentRoutingUnsynced(dep),
    /**
     * WHY they didn't sync, in the server's own words (`routeIssuesWarning`).
     *
     * The flag alone was not enough, and the gap showed: the banner had one hardcoded sentence
     * about a free `.opsh.io` URL failing to route through Openship Cloud's edge, and showed it
     * for every cause. A self-hosted project with three CUSTOM domains waiting on certificates
     * was told its free domain hadn't routed through a cloud it doesn't use — while the accurate
     * sentence ("routed but no HTTPS certificate yet — point DNS here, then Verify") sat unread
     * in this same meta blob.
     */
    routingWarning: (meta?.deployWarning ?? null) || null,
  };
}

/**
 * Whether the operator has this project switched ON — the ONE derived name every
 * client reads for that question.
 *
 * `disabled_at` is the storage (a timestamp: when the intent was recorded), and
 * both the project detail panel and the org "pause all" action want the boolean.
 * Each had guessed at its own field name — `project.active` and `project.enabled`
 * — and neither was ever sent, so both silently read `undefined` and defaulted to
 * "on": a disabled project rendered as Active, and "pause all" saw zero running
 * projects and did nothing. Derived here, in the one place that computes a
 * project's client-facing fields, so a third surface can't invent a fourth name.
 */
function readEnabled(p: Project): { enabled: boolean } {
  return { enabled: !p.disabledAt };
}

function projectServerDetails(server: Server | undefined, target: ReturnType<typeof readDeployMeta>["deployTarget"]) {
  return {
    serverName: server?.name || server?.sshHost || null,
    // Only project the provider mark for a customer server. Machine IDs and
    // connection metadata stay on the server, and Cloud keeps its own identity.
    serverProvider: target === "server" && server ? attachedProviderAccount(server)?.provider ?? null : null,
  };
}

/** Enrich a project row with computed fields. `deployTarget` is the
 *  only signal the dashboard needs — `deployTarget === "cloud"` IS
 *  the cloud-project test; the dashboard combines it with its own
 *  CloudContext.connected state to decide whether to render the
 *  "Reconnect Openship Cloud" gate. No duplicate booleans here. */
export async function enrichProject(p: Project) {
  const production = p.resources as ResourceConfig | null;
  const build = p.buildResources as ResourceConfig | null;

  let activeDep: Deployment | null = null;
  if (p.activeDeploymentId) {
    activeDep = (await findActiveDeployment(p)) ?? null;
  }
  const { deployTarget, serverId } = readDeployMeta(p, activeDep);
  const deployed = (activeDep?.meta as { awsRelease?: Project["awsRelease"] } | null)?.awsRelease;
  let server: Server | undefined;
  if (serverId) {
    // Org-scoped: the meta half of `serverId` above is a client-supplied snapshot
    // value, so an unscoped read leaks a foreign server's name/sshHost into this
    // projection. Same gate as build-status.service.ts.
    server = await repos.server.getInOrganization(serverId, p.organizationId);
  }

  // The live migration, if any. Here rather than in the migration module because it is
  // STATUS: a project being moved between servers is not simply "Live", and every surface
  // that renders a project — cards, sidebar, the page header, its own Advanced tab — already
  // reads this payload. Anywhere else would be a second thing to fetch and a second place
  // for the answer to disagree.
  const [activeMigration, runtimeHealth] = await Promise.all([
    loadActiveMigration(p.id), loadProjectRuntimeHealth([p]),
  ]);

  return {
    ...p,
    deployTarget,
    serverId,
    ...projectServerDetails(server, deployTarget),
    activeMigration,
    runtimeUnhealthy: (runtimeHealth.get(p.id)?.length ?? 0) > 0,
    ...readEnabled(p),
    ...readActiveDeploymentSummary(activeDep, p.providerImport),
    ...(p.awsRelease?.kind === "compose" && (!p.activeDeploymentId || deployed?.kind === "compose") && {
      activeAwsRoutes: awsComposeRoutes(deployed?.compose),
    }),
    resources: encodeResources(production, build, p.sleepMode ?? "auto_sleep", p.port ?? 3000, {
      automaticBuild: deployTarget === "cloud" && env.CLOUD_MODE,
    }),
  };
}

/**
 * Batch variant of enrichProject — pre-fetches every active deployment
 * + every referenced server in two SQL round trips for N projects,
 * then enriches each project from the lookup maps. Used by the home
 * page (getHome) where the per-project query fan-out is the hottest
 * source of N+1 latency.
 *
 * Per-project query count: 0 (data is pre-fetched).
 * Total SQL cost: 1 (deployment.findManyById) + 1 (server.getMany) + 1
 * (dockerMigrationRun.findActiveForProjects, self-hosted only) + 1
 * (serviceIncident.listOpenForActiveProjects, self-hosted only).
 */
export async function enrichProjectsBatch(
  projects: Project[],
): Promise<Array<Awaited<ReturnType<typeof enrichProject>>>> {
  const activeDeploymentIds = projects
    .map((p) => p.activeDeploymentId)
    .filter((id): id is string => Boolean(id));
  const deployments = await repos.deployment
    .findManyById(activeDeploymentIds)
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return new Map<string, Deployment>(); });

  const serverIds = new Set<string>();
  for (const project of projects) {
    const d = project.activeDeploymentId ? activeDeploymentForProject(project, deployments.get(project.activeDeploymentId)) : undefined;
    if (!d) continue;
    const meta = d.meta as { serverId?: string } | null;
    if (meta?.serverId) serverIds.add(meta.serverId);
  }
  // Prefetch the durable column's servers too — readDeployMeta coalesces to it when the
  // snapshot dropped serverId, so its name must be in the map (see below).
  for (const p of projects) {
    if (p.serverId) serverIds.add(p.serverId);
  }
  const servers = await repos.server
    .getMany(Array.from(serverIds))
    .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return new Map<string, Server>(); });

  // ONE statement for every project's live run, so the "Migrating" pill on a list of 50
  // projects costs a query rather than 50. The map is empty on cloud (no migrations there)
  // and on any failure — a lookup for a status pill must never fail a project list.
  const [activeMigrations, runtimeHealth] = await Promise.all([
    loadActiveMigrations(projects.map((p) => p.id)), loadProjectRuntimeHealth(projects),
  ]);

  return projects.map((p) => {
    const production = p.resources as ResourceConfig | null;
    const build = p.buildResources as ResourceConfig | null;

    let activeDep: Deployment | null = null;
    if (p.activeDeploymentId) {
      activeDep = activeDeploymentForProject(p, deployments.get(p.activeDeploymentId)) ?? null;
    }
    const { deployTarget, serverId } = readDeployMeta(p, activeDep);
    const server = serverId ? servers.get(serverId) : undefined;

    return {
      ...p,
      deployTarget,
      serverId,
      ...projectServerDetails(server?.organizationId === p.organizationId ? server : undefined, deployTarget),
      activeMigration: readActiveMigration(activeMigrations.get(p.id)),
      runtimeUnhealthy: (runtimeHealth.get(p.id)?.length ?? 0) > 0,
      ...readEnabled(p),
      ...readActiveDeploymentSummary(activeDep, p.providerImport),
      resources: encodeResources(production, build, p.sleepMode ?? "auto_sleep", p.port ?? 3000, {
        automaticBuild: deployTarget === "cloud" && env.CLOUD_MODE,
      }),
    };
  });
}


/** Validate and normalize one complete release source before it can become a
 * project's source identity. Keeping this at the service boundary means create,
 * ensure and the explicit source-transition endpoint cannot persist shapes the
 * resolver/runtime interpret differently. */
function normalizeReleaseSource(input: ReleaseSource): ReleaseSource {
  if (!input || typeof input !== "object") {
    throw new ValidationError("Release source must be an object.");
  }
  if (input.mode !== "github" && input.mode !== "url") {
    throw new ValidationError('Release source mode must be "github" or "url".');
  }

  let artifactKind: ReturnType<typeof releaseArtifactKind>;
  try {
    artifactKind = releaseArtifactKind(input);
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/projects/project-crud.service");
    throw new ValidationError(safeErrorMessage(err));
  }

  type ReleaseSourceStringKey = Exclude<
    keyof ReleaseSource,
    "mode" | "artifactKind" | "trackReleases"
  >;
  const optionalString = (key: ReleaseSourceStringKey): string | undefined => {
    const value = input[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
      throw new ValidationError(`releaseSource.${key} must be a string.`);
    }
    return value.trim() || undefined;
  };

  if (input.trackReleases !== undefined && typeof input.trackReleases !== "boolean") {
    throw new ValidationError("releaseSource.trackReleases must be a boolean.");
  }

  const strings = {
    repo: optionalString("repo"),
    assetTemplate: optionalString("assetTemplate"),
    imageTemplate: optionalString("imageTemplate"),
    os: optionalString("os"),
    arch: optionalString("arch"),
    distUrl: optionalString("distUrl"),
    sha256Url: optionalString("sha256Url"),
    sha256: optionalString("sha256"),
    versionUrl: optionalString("versionUrl"),
    channel: optionalString("channel"),
    pinnedVersion: optionalString("pinnedVersion"),
  };

  if (strings.pinnedVersion && !RELEASE_VERSION_PATTERN.test(strings.pinnedVersion)) {
    throw new ValidationError("Invalid pinned release version.");
  }

  // Persist an explicit allow-list, not the request object. Apart from keeping
  // imported/runtime JSON honest, this prevents a future caller from smuggling
  // an unrelated field into releaseSource and accidentally turning it into a
  // second source contract that only one layer understands.
  const source: ReleaseSource = {
    mode: input.mode,
    ...(input.artifactKind !== undefined ? { artifactKind } : {}),
    ...(strings.repo ? { repo: strings.repo } : {}),
    ...(strings.assetTemplate ? { assetTemplate: strings.assetTemplate } : {}),
    ...(strings.imageTemplate ? { imageTemplate: strings.imageTemplate } : {}),
    ...(strings.os ? { os: strings.os } : {}),
    ...(strings.arch ? { arch: strings.arch } : {}),
    ...(strings.distUrl ? { distUrl: strings.distUrl } : {}),
    ...(strings.sha256Url ? { sha256Url: strings.sha256Url } : {}),
    ...(strings.sha256 ? { sha256: strings.sha256 } : {}),
    ...(strings.versionUrl ? { versionUrl: strings.versionUrl } : {}),
    ...(strings.channel ? { channel: strings.channel } : {}),
    ...(strings.pinnedVersion ? { pinnedVersion: strings.pinnedVersion } : {}),
    ...(input.trackReleases !== undefined ? { trackReleases: input.trackReleases } : {}),
  };

  if (source.mode === "github") {
    const invalidRepo = validateReleaseRepository(source.repo ?? "");
    if (invalidRepo) throw new ValidationError(invalidRepo);
  }

  if (artifactKind === "image") {
    if (!source.imageTemplate) {
      throw new ValidationError("A container release source requires imageTemplate.");
    }
    if (source.mode === "url" && !source.versionUrl && !source.pinnedVersion) {
      throw new ValidationError(
        "A URL-based container release requires versionUrl or pinnedVersion.",
      );
    }
    if (source.versionUrl) {
      const invalidUrl = validateReleaseVersionUrl(source.versionUrl);
      if (invalidUrl) throw new ValidationError(invalidUrl);
    }
    if (
      source.assetTemplate ||
      source.distUrl ||
      source.sha256Url ||
      source.sha256 ||
      source.os ||
      source.arch
    ) {
      throw new ValidationError(
        "Container release sources cannot include archive asset, dist, checksum, OS, or architecture fields.",
      );
    }
    if (source.mode === "url" && source.repo) {
      throw new ValidationError("A URL-based release source cannot also specify a GitHub repo.");
    }
    if (source.mode === "github" && source.versionUrl) {
      throw new ValidationError("A GitHub release source cannot also specify versionUrl.");
    }
    try {
      // A pinned release is already known, so validate the exact reference the
      // first deployment will use. Dynamic sources use a representative safe
      // tag to validate placement, placeholders and the resulting OCI shape
      // without resolving any network source during configuration.
      const tag = source.pinnedVersion ?? "v1.2.3";
      renderReleaseImage(source.imageTemplate, { version: tag.replace(/^v/i, ""), tag });
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/projects/project-crud.service");
      throw new ValidationError(safeErrorMessage(err));
    }
  } else if (source.imageTemplate) {
    throw new ValidationError(
      'imageTemplate requires artifactKind: "image"; omitted artifactKind is the legacy archive mode.',
    );
  }

  return source;
}

function resolveProjectSource(data: TCreateProjectBody) {
  // Release/dist source: a prebuilt dist, no git repo and no stored localPath
  // (its dir is resolved per-deploy). The source repo, if any, lives in
  // releaseSource — the project-level gitOwner/gitRepo columns stay null so the
  // commit-drift path is never taken for it.
  const isRelease = isReleaseProvider(data.gitProvider);
  if (isRelease && !data.releaseSource) {
    throw new ValidationError("A release project requires releaseSource.");
  }
  const releaseSource = isRelease
    ? normalizeReleaseSource(data.releaseSource as ReleaseSource)
    : null;
  const isReleaseImage = releaseSource !== null && releaseArtifactKind(releaseSource) === "image";
  if (
    isReleaseImage &&
    (data.projectType === "services" || data.composePath || isServicesFramework(data.framework))
  ) {
    throw new ValidationError(
      "A project-level release image deploys one app; configure images on individual services for a multi-service project.",
    );
  }
  const releaseWorkload = isReleaseImage
    ? resolveWorkloadColumns({
        workloadType: data.workloadType,
        hasServer: data.hasServer,
        productionMode: data.productionMode,
      })
    : null;
  if (releaseWorkload?.workloadType === "static") {
    throw new ValidationError(
      "A prebuilt container image must be configured as a web app or worker, not a static site.",
    );
  }
  // Archive releases resolve a prebuilt dir onto THIS box's filesystem and are
  // therefore self-hosted-only. Container releases are materialized by the
  // selected runtime (Docker pull / Cloud image workspace) and are cloud-safe.
  if (isRelease && env.CLOUD_MODE && releaseArtifactKind(releaseSource!) === "archive") {
    throw new ForbiddenError("Release/dist source projects are not available in cloud mode");
  }
  const safeLocalPath =
    !isRelease && data.localPath && !env.CLOUD_MODE ? data.localPath : undefined;
  const gitOwner = isRelease || safeLocalPath ? undefined : data.gitOwner;
  const gitRepo = isRelease || safeLocalPath ? undefined : data.gitRepo;

  return {
    safeLocalPath,
    gitOwner,
    gitRepo,
    gitProvider: isRelease ? "release" : safeLocalPath ? "local" : (data.gitProvider ?? DEFAULT_GIT_PROVIDER),
    gitUrl: gitRepositoryUrl(data.gitProvider, gitOwner, gitRepo),
    releaseSource,
  };
}

function normalizeEnvironmentSlug(input?: string | null, fallback = "production") {
  return slugify(input || fallback) || fallback;
}

/**
 * The compose pin as it should hit the column: a trimmed path, or NULL to go back
 * to detecting the root. Blank-means-null in ONE place, because every write path
 * needs it — the settings form sends `""` for a blanked field, and the deploy
 * wizard sends `""` when the user clears the pin. Returning `""` instead would
 * leave a falsy-but-present value that still counts as "declared" downstream.
 */
function normalizeComposePath(value: string | null | undefined): string | null {
  return value?.trim() ? value.trim() : null;
}

/**
 * Roles enter through the same rules as `openship.json`'s `roles`: run the value
 * through the config parser so a hand-built request cannot persist what a repo
 * file could not declare. undefined = not sent (leave unchanged / create NULL),
 * null and [] pass through as given. The parsed result is what gets stored, so
 * it never carries the preset-only `when`/`unless` fields.
 */
function validateRoles(roles: unknown): TCreateProjectBody["roles"] {
  if (roles === undefined || roles === null) return roles;
  const { config, errors } = parseOpenshipConfig({ roles });
  if (errors.length > 0) {
    throw new ValidationError(`Invalid roles: ${errors.join("; ")}`);
  }
  // parseRoles rejects kind "web", so the result fits the wire shape.
  return (config?.roles ?? []) as NonNullable<TCreateProjectBody["roles"]>;
}

function environmentNameFromSlug(slug: string) {
  return (
    slug
      .split("-")
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ") || "Production"
  );
}

type ResolvedCreateProjectBody = TCreateProjectBody & Pick<TEnsureProjectBody, "services"> & { workspaceId?: string };

async function ensureProjectApp(data: ResolvedCreateProjectBody, slug: string, organizationId: string) {
  return withProjectCreationLock(organizationId, async () => {
    let app = await repos.projectGroup.findBySlugInOrg(organizationId, slug);
    if (app) return { app, created: false };
    await assertProjectQuota(organizationId, data.workspaceId ?? null, data.serverId);

    const source = resolveProjectSource(data);

    app = await repos.projectGroup.create({
      organizationId,
      name: data.name,
      slug,
      gitProvider: source.gitProvider,
      gitOwner: source.gitOwner,
      gitRepo: source.gitRepo,
      gitUrl: source.gitUrl,
      installationId: data.installationId,
    });

    return { app, created: true };
  });
}

interface WorkloadColumns {
  workloadType: WorkloadType;
  hasServer: boolean;
  productionMode: ProductionMode;
}

/**
 * The workload axis is THREE columns kept in lockstep (issue #538): the explicit
 * `workloadType` (the source of truth — `web` | `worker` | `static`) and its two
 * legacy mirrors `hasServer` / `productionMode` that older readers and rollback
 * snapshots still depend on. Historically the coupling `hasServer===false ⇒
 * productionMode="static"` was re-derived at every write site, and there was no
 * way to express `worker`. This is the single choke point: give it whatever the
 * caller expressed (any of the three, in priority order workloadType > hasServer
 * > productionMode) and it returns all three columns, consistent by
 * construction. Returns `null` when the caller expressed nothing about the axis,
 * so an update leaves those columns untouched.
 */
function resolveWorkloadColumns(intent: {
  workloadType?: string | null;
  hasServer?: boolean;
  productionMode?: ProductionMode;
}): WorkloadColumns | null {
  const explicit = toWorkloadType(intent.workloadType);
  // Fold the weaker signals into a workload only when nothing stronger was
  // given. `worker` is NOT reachable from a legacy signal — a portless worker
  // has never had a legacy encoding, so it only ever arrives via an explicit
  // `workloadType`. In particular productionMode "standalone" is a self-
  // contained WEB server (Next standalone output), not a worker.
  const seed: WorkloadType | undefined =
    explicit ??
    (intent.hasServer !== undefined
      ? intent.hasServer
        ? "web"
        : "static"
      : intent.productionMode === "static"
        ? "static"
        : intent.productionMode === "host" || intent.productionMode === "standalone"
          ? "web"
          : undefined);
  if (seed === undefined) return null;
  const workload = resolveWorkload(seed, undefined);
  return {
    workloadType: workload,
    // Only a web workload has a listening server; a worker and a static site
    // both have `hasServer=false` — the legacy boolean can't tell them apart,
    // which is exactly why `workloadType` exists.
    hasServer: workload === "web",
    // An explicit productionMode wins (e.g. a Next "standalone" web app that is
    // still hasServer=true); otherwise map from the workload.
    productionMode:
      intent.productionMode ??
      (workload === "static" ? "static" : workload === "worker" ? "standalone" : "host"),
  };
}

function buildProductionProjectInput(
  groupId: string,
  data: ResolvedCreateProjectBody,
  slug: string,
  routing: ProjectRouteState,
  organizationId: string,
  workload: WorkloadColumns,
): Omit<NewProject, "id"> {
  const source = resolveProjectSource(data);
  const isReleaseImage =
    source.releaseSource !== null && releaseArtifactKind(source.releaseSource) === "image";
  return {
    organizationId,
    groupId,
    ...(data.cloudflareRelease && { cloudflareRelease: data.cloudflareRelease }),
    ...(data.awsRelease && { awsRelease: data.awsRelease }),
    serverId: data.serverId ?? null,
    workspaceId: data.workspaceId ?? null,
    name: data.name,
    slug,
    environmentName: "Production",
    environmentSlug: "production",
    environmentType: "production",
    localPath: source.safeLocalPath,
    gitProvider: source.gitProvider,
    gitOwner: source.gitOwner,
    gitRepo: source.gitRepo,
    gitBranch: data.gitBranch ?? "main",
    gitUrl: source.gitUrl,
    releaseSource: source.releaseSource,
    installationId: data.installationId,
    autoDeploy: !!(env.CLOUD_MODE && data.installationId && source.gitOwner && source.gitRepo),
    githubChecks: data.githubChecks,
    autoDeployCancelBuilds: data.autoDeployCancelBuilds,
    framework: normalizeFramework(data.framework),
    packageManager: data.packageManager ?? "npm",
    installCommand: data.installCommand,
    runtimeInstallCommand: data.runtimeInstallCommand?.trim() || null,
    buildCommand: data.buildCommand,
    outputDirectory: data.outputDirectory,
    productionPaths: data.productionPaths,
    // undefined (not declared) leaves the column NULL, which resolves to the
    // stack's persistentPaths at deploy — that's what makes it zero-config.
    volumes: data.volumes,
    rootDirectory: data.rootDirectory,
    composePath: normalizeComposePath(data.composePath),
    startCommand: data.startCommand,
    // undefined (not declared) leaves the column NULL = no release phase, which
    // is what every project did before the phase existed.
    releaseCommands: data.releaseCommands ?? null,
    // undefined (not declared) leaves the column NULL = web only, which is what
    // every project was before roles existed.
    roles: data.roles ?? null,
    buildImage: data.buildImage,
    runtimeVersion: data.runtimeVersion,
    runtimeImage: data.runtimeImage,
    productionMode: workload.productionMode,
    port: data.port ?? 3000,
    hasServer: workload.hasServer,
    hasBuild: isReleaseImage ? false : (data.hasBuild ?? true),
    workloadType: workload.workloadType,
    // Source/build axes are explicit OVERRIDES only — null means "derive at
    // read time from framework/source", which is what every existing row does.
    sourceKind: isReleaseImage ? "image" : (data.sourceKind ?? null),
    buildKind: isReleaseImage ? "prebuilt" : (data.buildKind ?? null),
    workspacePrepareCommand:
      data.projectType === "monorepo" ? (data.monorepoWorkspace?.prepareCommand ?? null) : null,
    cloudStaticHosting: data.cloudStaticHosting ?? "pages",
    routingConfig: data.routingConfig ?? null,
    rollbackWindow:
      data.rollbackWindow != null ? normalizeRollbackWindow(data.rollbackWindow) : null,
    defaultRollbackStrategy: data.defaultRollbackStrategy ?? undefined,
    // Edge→app upstream addressing. Omitted → schema default "auto" (loopback-
    // port). The wizard seeds this from the user's route-strategy default.
    routeStrategy: data.routeStrategy ?? undefined,
    // Deploy-time readiness gate. Omitted → null → OFF: the deploy does no
    // post-start waiting. Only set when the wizard's Health section (or
    // openship.json's `readiness`) opted in.
    readiness: data.readiness ?? null,
    isApp: data.isApp ?? false,
    appTemplateId: data.appTemplateId ?? null,
    // Services / docker(-compose) projects can only run on the Docker runtime, so
    // pin it at creation — same rule the deploy wizard applies via
    // normalizeRuntimeMode. Without this the row's runtime_mode is null, the
    // deploy resolves to "bare", and a compose deploy fails with "services are
    // not supported on the bare runtime". Git apps/monorepos stay null (chosen at
    // deploy time).
    runtimeMode:
      isReleaseImage || data.projectType === "services" || data.projectType === "docker"
        ? "docker"
        : null,
  };
}

function assertUniqueMonorepoNames(data: EnsureProjectBody): void {
  const names = data.monorepoApps?.map((app) => app.name) ?? [];
  if (new Set(names).size !== names.length)
    throw new ValidationError("Each monorepo app must have a unique name.");
}

async function persistMonorepoApps(projectId: string, data: TCreateProjectBody): Promise<void> {
  if (data.projectType !== "monorepo" || !data.monorepoApps?.length) return;

  // #336: monorepo rows are masked on read too (withDrift has no kind filter),
  // so a client echoing them back sends the sentinel — unmask-merge against the
  // stored row before persisting, same rule as persistComposeServices, else an
  // edit clobbers the stored secret / ships "••••••••" into the container.
  //
  // The rows are read for the hostname gate too (#342): a sub-app's custom domain
  // becomes a vhost like any other, so a bogus one is refused here — except when
  // the row already carries it, which is just this payload echoing stored state back.
  const needsRows =
    data.monorepoApps.some((app) => hasMaskedValue(app.environment)) ||
    customHostnamesOf(data.monorepoApps).length > 0;
  const storedRows = needsRows ? await repos.service.listByProjectKind(projectId, "monorepo") : [];
  const storedEnvByName = new Map<string, Record<string, string>>(
    storedRows.map((row) => [row.name, (row.environment as Record<string, string> | null) ?? {}]),
  );
  assertValidCustomDomains(data.monorepoApps, { known: customHostnamesOf(storedRows) });

  await repos.service.syncMonorepoApps(
    projectId,
    data.monorepoApps.map((app) => ({
      name: app.name,
      rootDirectory: app.rootDirectory,
      framework: app.framework ?? null,
      packageManager: app.packageManager ?? null,
      buildImage: app.buildImage ?? null,
      installCommand: app.installCommand ?? null,
      runtimeInstallCommand: app.runtimeInstallCommand?.trim() || null,
      buildCommand: app.buildCommand ?? null,
      startCommand: app.startCommand ?? null,
      outputDirectory: app.outputDirectory ?? null,
      port: app.port ?? null,
      publicEndpoints: app.publicEndpoints,
      enabled: app.enabled ?? true,
      exposed: app.exposed ?? true,
      exposedPort: app.port != null ? String(app.port) : null,
      domain: app.domain ?? null,
      customDomain: app.customDomain ?? null,
      domainType: app.domainType ?? "free",
      environment: hasMaskedValue(app.environment)
        ? unmaskEnv(app.environment, storedEnvByName.get(app.name) ?? null)
        : (app.environment ?? {}),
    })),
  );
}

/**
 * Persist the compose services carried by an ensure request — the counterpart to
 * `persistMonorepoApps` for the OTHER multi-app shape.
 *
 * The folder-upload flow (folder/scan → projects/ensure → deployments/build/access)
 * has no other step that owns the parsed compose: without this, `ensure` created
 * the project and dropped the scan's `services`, so the first deploy ran the
 * services pipeline against ZERO rows and failed with "No services were found
 * for this project" (#334).
 *
 * `syncFromCompose` OWNS the compose rows (creates/updates listed ones, removes
 * unlisted), so the caller must send the whole set — the same contract as
 * POST /projects/:id/services/sync. Monorepo rows are a different `kind` and
 * survive untouched.
 *
 * #336: the scan MASKS compose env on output, so a client echoing its `services`
 * back sends the `••••••••` sentinel. Unmask-merge before persisting — same rule
 * as every other write path (syncComposeServices, createService, build/access):
 * restore from the upload session the scan captured pre-mask, else the stored row,
 * else drop the key. The sentinel is never written.
 */
async function persistComposeServices(
  project: Project,
  data: EnsureProjectBody,
  session?: FolderSession,
): Promise<void> {
  if (!data.services?.length) return;
  const projectId = project.id;

  // #342: a compose service's custom domain becomes a vhost like the project's own,
  // so it gets the same shape gate — exempting hostnames the stored rows already
  // carry, so re-syncing a project that holds a bad one isn't refused outright.
  // Only reads the rows when a custom hostname is actually in play.
  if (customHostnamesOf(data.services).length) {
    const rows = await repos.service.listByProject(projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return []; });
    assertValidCustomDomains(data.services, { known: customHostnamesOf(rows) });
  }

  let services: ParsedComposeServiceInput[] = data.services;
  if (services.some((svc) => hasMaskedValue(svc.environment) || hasMaskedValue(svc.buildArgs))) {
    // Same precedence as requestBuildAccess: stored rows first, then the upload
    // session — for a fresh scan the uploaded compose is the newer truth.
    const realEnvByName = new Map<string, Record<string, string>>();
    const realArgsByName = new Map<string, Record<string, string | null>>();
    for (const row of await repos.service.listByProject(projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return []; })) {
      realEnvByName.set(row.name, (row.environment as Record<string, string> | null) ?? {});
      if (row.buildArgs) realArgsByName.set(row.name, row.buildArgs);
    }
    if (session && (!session.projectId || session.projectId === projectId)) {
      for (const svc of session.services ?? []) {
        if (svc.name && svc.environment) realEnvByName.set(svc.name, svc.environment);
        if (svc.name && svc.buildArgs) realArgsByName.set(svc.name, svc.buildArgs);
      }
    }
    services = services.map((svc) => {
      if (hasMaskedValue(svc.buildArgs)) {
        svc = { ...svc, buildArgs: unmaskBuildArgs(svc.buildArgs, realArgsByName.get(svc.name)) };
      }
      if (!hasMaskedValue(svc.environment)) return svc;
      const restored = unmaskEnv(svc.environment, realEnvByName.get(svc.name) ?? null);
      if (Object.keys(restored).length < Object.keys(svc.environment ?? {}).length) {
        // Warn so a secret lost this way is traceable (mirrors createService).
        errorDiagnostics.warn("platform/engine/modules/projects/project-crud.service",
          `[ensureProject] service "${svc.name}": dropped masked env value(s) with no stored source` +
            (data.uploadSessionId ? "" : " — pass uploadSessionId to restore them"),
        );
      }
      return { ...svc, environment: restored };
    });
  }

  // A full service list owns the desired configuration. It is only the source
  // of record for imports that cannot be scanned again at build time.
  await repos.service.syncFromCompose(projectId, services, {
    composeAuthoritative: !hasComposeFileSource(project),
  });
}

/** Validate the same plan as deploy preflight before an invalid import can
 * create a project, overwrite its configuration, or reserve routes. */
async function validateComposeImport(data: ResolvedCreateProjectBody) {
  if (data.awsRelease?.kind !== "compose") return;
  if (!data.services?.length || data.monorepoApps?.length || data.serverId || data.cloudflareRelease)
    throw new ValidationError("Select one AWS destination and include the full Compose service list.");
  const { planAwsCompose } = await import("../deployments/compose/aws/plan");
  const plan = planAwsCompose({
    awsRelease: data.awsRelease,
    rootDirectory: data.rootDirectory ?? "",
    composeServices: data.services.map(service => ({
      ...service,
      ports: service.ports ?? [],
      dependsOn: service.dependsOn ?? [],
      environment: service.environment ?? {},
      volumes: service.volumes ?? [],
    })),
  });
  if (plan.services.some(service => service.build) && (!data.gitOwner || !data.gitRepo))
    throw new ValidationError("Choose a Git repository to build Compose images on AWS.");
}

/** A new hosted environment provisions a separate application on the account. */
async function authorizeHostingPlacement(
  ctx: RequestContext | undefined,
  organizationId: string,
  binding: Parameters<typeof managedDestination>[0] & { framework?: string | null },
  workload: WorkloadType,
  linkCheck?: WorkerLinkCheck,
) {
  const issue = cloudflareFrameworkIssue(
    binding.cloudflareRelease,
    normalizeFramework(binding.framework),
    workload,
  );
  if (issue) throw new ValidationError(issue);
  const hosting = managedDestination(binding);
  if (!hosting) return;
  if (!ctx || ctx.organizationId !== organizationId || (binding.cloudflareRelease && binding.awsRelease))
    throw new ValidationError("Choose a single deployment destination in the active organization.");
  if (binding.cloudflareRelease) {
    const { storage, events } = binding.cloudflareRelease;
    if (events !== undefined) {
      const { assertWorkerEventApproval } = await import("../compute/cloudflare/approval");
      assertWorkerEventApproval(events);
    }
    if (storage) {
      validateWorkerStorage(storage);
    }
  }
  if (binding.awsRelease && !awsDestinationReady(binding.awsRelease))
    throw new ValidationError("Choose a build machine available for this AWS region and build image.");
  const { authorization } = await import("../../lib/authorization");
  await authorization.authorize({ ...ctx, scopeMode: "fixed" }, {
    resourceType: "server", resourceId: "*", action: "admin",
  });
  const { requireManagedReleaseAccount } = await import("../deployments/managed-release");
  if (linkCheck && binding.cloudflareRelease?.linkedWorker)
    return requireManagedReleaseAccount(organizationId, hosting, { linkCheck });
  return requireManagedReleaseAccount(organizationId, hosting);
}

async function createProductionProject(
  data: ResolvedCreateProjectBody,
  slug: string,
  organizationId: string,
  access?: { tokenId: string },
  ctx?: RequestContext,
) {
  // Reject incompatible runtime settings before any group/project insert.
  await validateComposeImport(data);
  assertRuntimeVersionTarget(data);
  data = { ...data, ...runtimeProjectUpdate(null, data) };
  // Same rules as openship.json; before any group/project insert.
  const roles = validateRoles(data.roles);
  if (roles !== undefined) data = { ...data, roles };
  // The project type is derived from persisted service rows. Accepting an
  // explicit monorepo without app metadata creates a different project from
  // the one requested (including CLI --type monorepo). Reject before writes.
  if (data.projectType === "monorepo" && !data.monorepoApps?.length) {
    throw new ValidationError(
      "A monorepo project requires detected app metadata (monorepoApps). Scan/import the workspace first, or create separate projects for independently managed processes.",
    );
  }
  // Authorize the same effective workload we persist, including legacy inputs.
  const workload: WorkloadColumns = resolveWorkloadColumns(data) ?? {
    workloadType: "web",
    hasServer: true,
    productionMode: "host",
  };
  // A server id is a host-root capability, not an arbitrary foreign key. Verify
  // it through the same org-scoped repository used by deployment preflight,
  // and do it before ensureProjectApp writes anything so a rejected binding is
  // atomic (no orphan project-group row).
  const hosting = managedDestination(data);
  if (hosting && data.serverId)
    throw new ValidationError("Choose a single deployment destination.");
  const placement = await authorizeHostingPlacement(
    ctx,
    organizationId,
    data,
    workload.workloadType,
    "create",
  );
  if (normalizeFramework(data.framework) === "cloudflare-worker") assertWorkerBuild(data);
  const selectedServer = data.serverId
    ? await requireOrgServer(data.serverId, organizationId)
    : null;
  assertDestinationRoutingCapabilities(data.routingConfig, {
    awsRelease: data.awsRelease,
    cloudflareRelease: data.cloudflareRelease,
    workspaceId: selectedServer?.workspaceId,
  });
  if (selectedServer && !env.CLOUD_MODE) {
    if (selectedServer.workspaceId) {
      const { requireLinkedCloudServer } = await import("../../lib/cloud/server-link");
      await requireLinkedCloudServer(organizationId, selectedServer.workspaceId);
    }
  }
  // Workspace ownership is always derived from the selected server.
  data = { ...data, workspaceId: undefined };
  if ((!hosting && env.CLOUD_MODE && !await isCustomerServer(organizationId, selectedServer?.id)) || selectedServer?.workspaceId) {
    const { workspace, server } = await resolveCloudProjectServer(organizationId, data.serverId, ctx);
    if (workspace) {
      data = { ...data, workspaceId: workspace.id, serverId: server.id };
    }
  }

  assertDestinationRoutingCapabilities(data.routingConfig, { awsRelease: data.awsRelease, cloudflareRelease: data.cloudflareRelease, workspaceId: data.workspaceId });

  // Multi-tenant SaaS: never trust a client-supplied installationId. It binds the
  // project to a GitHub App installation, and the push-webhook fan-out deploys by
  // matching project.installationId to the DELIVERY's installation (webhook-push.ts
  // triggerBranchDeployments). A tenant could otherwise claim another org's
  // installation id (or just reference another org's repo string) and get fanned into
  // that org's pushes — leaking the repo's commit metadata into their delivery feed
  // and triggering unauthorized deploys. Resolve the installation from the caller's
  // OWN org + owner; if this org hasn't installed the App on that owner, drop it so
  // the project can never match — and thus never join — another org's push delivery.
  //
  // Sits HERE, at the funnel, and not at the callers: it used to live in
  // createProject only, so `ensureProject` — which reaches creation directly, and is
  // the path the folder-upload deploy flow takes — wrote the raw body value AND
  // force-enables autoDeploy. Same shape as every other gate we have had to move:
  // put it where the row is written, not on one of the roads leading there.
  // (linkProjectRepo resolves it server-side on its own path.)
  if (hasProjectRepository(data)) {
    const provider = getGitProvider(data.gitProvider ?? DEFAULT_GIT_PROVIDER);
    if (await provider.connections.managesInstallations(organizationId)) {
      data.installationId =
        (await provider.connections.installation(organizationId, data.gitOwner!.trim())) ?? undefined;
    } else if (env.CLOUD_MODE) {
      data.installationId = undefined;
    }
  } else {
    data.installationId = undefined;
  }

  // Atomic free-domain gate — same rule and shape as updateProject. When the
  // caller EXPLICITLY sends endpoints, a free (*.opsh.io) route only resolves
  // behind the Openship Cloud edge, so refuse BEFORE any group/project row is
  // written on a disconnected instance (no dead "Pending" route persisted). The
  // auto-derived default (data.publicEndpoints undefined) is deliberately NOT
  // gated — that path must keep working on a self-hosted instance.
  if (data.publicEndpoints !== undefined || data.services?.length) {
    await assertFreeEndpointsAllowed(
      organizationId,
      [
        ...normalizeStoredPublicEndpoints(data.publicEndpoints),
        ...(data.services?.length ? composeEndpointChanges(data.services).endpoints : []),
      ],
      { workspaceId: data.workspaceId },
    );
  }
  // Same placement, same reason as the free-endpoint gate above: refuse a bogus
  // custom hostname BEFORE ensureProjectApp writes a project-group row, so a rejected
  // create leaves nothing behind (the funnel and the persist* helpers below would
  // each catch it, but only after that row exists). Unconditional: a brand-new
  // project has no prior hostnames, so everything in the body is net-new. #342
  // `services` only exists on the ensure body (which creates through here too).
  assertValidCustomDomains([
    { publicEndpoints: data.publicEndpoints },
    ...(data.monorepoApps ?? []),
    ...((data as Partial<EnsureProjectBody>).services ?? []),
  ]);
  const { app, created: appCreated } = await ensureProjectApp(data, slug, organizationId);
  const routing = deriveNextProjectRouteState(
    {
      slug,
    },
    {
      nextPublicEndpoints: data.publicEndpoints,
      slug,
    },
  );

  try {
    const created = await repos.project.create(
      {
        ...buildProductionProjectInput(app.id, data, slug, routing, organizationId, workload),
        expectedCloudflareAccountId: placement?.cloudflareAccountId,
      },
      access,
    );
    await persistProjectRouteState(created.id, routing.publicEndpoints);
    await persistMonorepoApps(created.id, data);
    return created;
  } catch (err) {
    if (appCreated) {
      await repos.projectGroup.softDelete(app.id).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service");
      });
    }
    throw err;
  }
}

/**
 * Create a `services` project while PRESERVING an explicit project id — the
 * re-import path (recovering an Openship project from a server's manifest). The
 * preserved id means the server's still-running containers (labelled
 * `openship.project=<id>`) re-attach immediately: teardown/reclaim/network
 * reconcile recognize them, and a later redeploy replaces same-id containers
 * cleanly. The slug is preserved when free, else uniquified (so the free
 * subdomain regenerates to the original). Enforces the quota and creates a
 * fresh project group; rolls the group back if the project insert fails.
 *
 * This deliberately does NOT go through `ensureProject` (name-based dedupe +
 * generated id) — re-import needs the exact id and a create-only path.
 */
export async function createServicesProjectWithId(opts: {
  id: string;
  name: string;
  slug: string;
  organizationId: string;
  hasBuild?: boolean;
  runtimeMode?: "bare" | "docker";
  gitProvider?: string | null;
  gitOwner?: string | null;
  gitRepo?: string | null;
  gitBranch?: string | null;
  autoDeploy?: boolean;
}): Promise<Project> {
  const { group, slug } = await withProjectCreationLock(opts.organizationId, async () => {
    await assertProjectQuota(opts.organizationId);
    const slug = await uniqueProjectSlug(opts.organizationId, opts.slug);
    const group = await repos.projectGroup.create({
      organizationId: opts.organizationId,
      name: opts.name,
      slug,
      gitProvider: opts.gitProvider ?? undefined,
      gitOwner: opts.gitOwner ?? undefined,
      gitRepo: opts.gitRepo ?? undefined,
      gitUrl: gitRepositoryUrl(opts.gitProvider, opts.gitOwner, opts.gitRepo),
    });
    return { group, slug };
  });

  try {
    const routing = deriveNextProjectRouteState({ slug }, { slug });
    const created = await repos.project.create({
      id: opts.id,
      organizationId: opts.organizationId,
      groupId: group.id,
      name: opts.name,
      slug,
      environmentName: "Production",
      environmentSlug: "production",
      environmentType: "production",
      gitProvider: opts.gitProvider ?? DEFAULT_GIT_PROVIDER,
      gitOwner: opts.gitOwner ?? undefined,
      gitRepo: opts.gitRepo ?? undefined,
      gitBranch: opts.gitBranch ?? "main",
      gitUrl: gitRepositoryUrl(opts.gitProvider, opts.gitOwner, opts.gitRepo),
      autoDeploy: !!opts.autoDeploy,
      framework: "unknown", // services project — the stack lives on each service row
      packageManager: "npm",
      hasServer: true,
      hasBuild: opts.hasBuild ?? false,
      workloadType: "web", // has running containers/servers; keep the axis column in sync

      // services ⇒ docker runtime (same rule buildProductionProjectInput applies).
      runtimeMode: opts.runtimeMode === "bare" ? "bare" : "docker",
    });
    await persistProjectRouteState(created.id, routing.publicEndpoints);
    return created;
  } catch (err) {
    await repos.projectGroup.softDelete(group.id).catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service");
    });
    throw err;
  }
}

/**
 * Link a Git repository to a project — the reusable core of the `linkRepo`
 * controller, callable WITHOUT a Hono Context (the migration orchestrator links
 * a repo to a freshly-adopted project, and it only has a RequestContext). Sets
 * the project's git fields, resolves the default branch, registers a push
 * webhook per the instance's strategy, and propagates the source to sibling
 * environments. Returns a discriminated outcome so each caller maps its own
 * response: the controller → HTTP JSON (incl. the app-not-installed install_url),
 * the orchestrator → best-effort log. Does NOT audit — the controller owns that.
 */
export type LinkProjectRepoOutcome =
  | { ok: true; owner: string; repo: string; branch: string; strategy: string; autoDeploy: boolean }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "invalid"; message: string }
  | { ok: false; code: "app_not_installed"; owner: string; installUrl: string };

export async function linkProjectRepo(
  ctx: RequestContext,
  projectId: string,
  input: { owner: string; repo: string; branch?: string; installationId?: number; provider?: string },
): Promise<LinkProjectRepoOutcome> {
  const { organizationId } = ctx;
  const owner = input.owner?.trim();
  const repo = input.repo?.trim();
  if (!owner || !repo)
    return { ok: false, code: "invalid", message: "owner and repo are required" };

  const result = await withLiveProjectRuntimeMutation(
    projectId,
    async (project): Promise<LinkProjectRepoOutcome> => {
      try {
        assertResourceInOrg(project, "Project", organizationId, projectId);
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service");
        return { ok: false, code: "not_found" } as const;
      }

      const provider = getGitProvider(input.provider ?? DEFAULT_GIT_PROVIDER);
      const ref = { provider: provider.id, namespace: owner, name: repo };
      const repository = gitRepository(ctx, ref);
      await repository.assertAccess("read");
      const strategy = await provider.connections.strategy(project!, organizationId);
      const installationId = strategy === "app"
        ? await provider.connections.installation(organizationId, owner)
        : null;
      if (strategy === "app" && !installationId) {
        const install = await provider.connections.installUrl(ctx);
        return { ok: false, code: "app_not_installed", owner, installUrl: install.url };
      }
      const info = await repository.info();
      const gitUrl = await provider.cloneUrl(organizationId, ref) ?? info.clone_url;
      const defaultBranch = input.branch?.trim() || info.default_branch;
      // A project_app is one source identity even if an old/partial write left its
      // environments inconsistent. Linking Git converges the whole group, so clear
      // release-only class overrides when ANY sibling still carries that source.
      const leavingReleaseSource = project!.groupId
        ? (await repos.project.listByGroup(project!.groupId)).some((sibling) =>
            isReleaseProvider(sibling.gitProvider),
          )
        : isReleaseProvider(project!.gitProvider);

      const gitFields: Record<string, unknown> = {
        gitProvider: provider.id,
        gitOwner: owner,
        gitRepo: repo,
        gitBranch: defaultBranch,
        gitUrl,
        // Source transition: a Git repo and a release image are mutually exclusive.
        // Clear every release-only/clone-bypass override atomically so the next
        // deploy derives its normal source/build class from the linked repository.
        releaseSource: null,
        localPath: null,
        sourceKind: null,
        // Release projects deliberately override these columns to describe a
        // prebuilt artifact. Clear those overrides when (and only when) leaving a
        // release source. Relinking an ordinary Git/local project must retain its
        // intentional Docker/build/runtime settings.
        ...(leavingReleaseSource
          ? { buildKind: null, hasBuild: true, runtimeMode: null, startCommand: null }
          : {}),
        webhookId: null,
        installationId: null,
        autoDeploy: false,
      };

      if (strategy === "app") {
        gitFields.installationId = installationId;
        gitFields.autoDeploy = true;
      } else if (strategy === "domain" || strategy === "repo") {
        // Register/reuse the repo webhook via the SHARED reconciler (org+repo scoped,
        // deactivates a superseded hook, fans the webhookId across same-repo projects)
        // — the exact path setAutoDeploy uses, instead of a bespoke registerWebhook.
        // A failure just means no auto-deploy yet; the link still succeeds and the
        // user can enable it later.
        const hookId = await ensureProjectWebhook(ctx, project!, ref, strategy).catch(
          (diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return null; },
        );
        if (hookId) {
          gitFields.webhookId = hookId;
          gitFields.autoDeploy = true;
        }
      }

      if (project!.groupId) {
        const sharedGitFields = {
          gitProvider: provider.id,
          gitOwner: owner,
          gitRepo: repo,
          gitUrl,
          installationId:
            typeof gitFields.installationId === "number"
              ? gitFields.installationId
              : null,
          releaseSource: null,
          localPath: null,
          sourceKind: null,
          ...(leavingReleaseSource
            ? { buildKind: null, hasBuild: true, runtimeMode: null, startCommand: null }
            : {}),
          webhookId: typeof gitFields.webhookId === "string" ? gitFields.webhookId : null,
          autoDeploy: Boolean(gitFields.autoDeploy),
        };
        await repos.project.updateSourceByApp(project!.groupId, sharedGitFields, {
          gitProvider: provider.id,
          gitOwner: owner,
          gitRepo: repo,
          gitUrl,
          installationId: sharedGitFields.installationId,
        });
        // Environments intentionally keep their own branches; only the environment
        // the operator linked adopts the selected/default branch.
        await repos.project.update(projectId, { gitBranch: defaultBranch });
      } else {
        await repos.project.update(projectId, gitFields);
      }

      return {
        ok: true,
        owner,
        repo,
        branch: defaultBranch,
        strategy,
        autoDeploy: !!gitFields.autoDeploy,
      };
    },
  );

  return result ?? { ok: false, code: "not_found" };
}

/** Atomically transition a whole project-environment group to a tracked
 * prebuilt container release. This is intentionally separate from generic
 * PATCH: source identity spans several columns and must never be half-written. */
export async function setProjectReleaseImageSource(
  projectId: string,
  organizationId: string,
  input: TSetReleaseSourceBody,
) {
  const project = await repos.project.findById(projectId);
  assertResourceInOrg(project, "Project", organizationId, projectId);

  const source = normalizeReleaseSource(input as ReleaseSource);
  if (releaseArtifactKind(source) !== "image") {
    throw new ValidationError('artifactKind must be "image" for this source transition.');
  }

  const siblings = project!.groupId
    ? await repos.project.listByGroup(project!.groupId)
    : [project!];
  for (const sibling of siblings) {
    if (sibling.composePath?.trim() || isServicesFramework(sibling.framework)) {
      throw new ValidationError(
        `Environment "${sibling.environmentName ?? sibling.name}" is configured for multiple services. Configure release images on its individual services instead.`,
      );
    }
    if (resolveWorkload(sibling.workloadType, sibling.hasServer) === "static") {
      throw new ValidationError(
        `Environment "${sibling.environmentName ?? sibling.name}" is static. Change it to a web app or worker before selecting a container image source.`,
      );
    }
  }
  const serviceSets = await Promise.all(
    siblings.map((sibling) => repos.service.listByProject(sibling.id)),
  );
  for (const services of serviceSets) {
    const enabledServices = services.filter((service) => service.enabled !== false);
    if (enabledServices.length > 0) {
      throw new ValidationError(
        "A project-level release image deploys one app. Remove or disable project services, or configure release images per service.",
      );
    }
  }

  const isExistingReleaseImage = siblings.every(
    (sibling) =>
      isReleaseProvider(sibling.gitProvider) &&
      sibling.releaseSource !== null &&
      releaseArtifactKind(sibling.releaseSource as ReleaseSource) === "image",
  );
  const releaseFields = {
    gitProvider: "release",
    gitOwner: null,
    gitRepo: null,
    gitUrl: null,
    installationId: null,
    localPath: null,
    releaseSource: source,
    sourceKind: "image",
    buildKind: "prebuilt",
    hasBuild: false,
    runtimeMode: "docker",
    // On the initial source transition, a command from Git/local is not an
    // image override, so clear it and preserve the image's baked-in command.
    // On image-to-image edits, omit the column entirely: every environment may
    // already carry an intentional command override and must retain it.
    ...(isExistingReleaseImage ? {} : { startCommand: null }),
    composePath: null,
    webhookId: null,
    webhookDomain: null,
    autoDeploy: false,
  } as const;

  if (project!.groupId) {
    await repos.project.updateSourceByApp(project!.groupId, releaseFields, {
      gitProvider: "release",
      gitOwner: null,
      gitRepo: null,
      gitUrl: null,
      installationId: null,
    });
  } else {
    await repos.project.update(projectId, releaseFields);
  }

  const updated = await repos.project.findById(projectId);
  return enrichProject(updated!);
}

/** Exported for the project CLONE, which needs the same "-2, -3, …" rule a fresh project gets —
 *  a duplicate named after its source collides by construction. */
export async function uniqueProjectSlug(organizationId: string, baseSlug: string) {
  let slug = baseSlug;
  let suffix = 2;

  while (await repos.project.findBySlugInOrg(organizationId, slug)) {
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }

  return slug;
}

/**
 * A cheap "current version" label for an app environment — the real axis for
 * apps (which have no meaningful git branch). Release/self → semver;
 * image apps → the running image tag. Null for git projects (they keep branch).
 */
async function resolveEnvVersion(row: Project, latest: Deployment | null): Promise<string | null> {
  if (row.appTemplateId === "openship") return readApiVersion();
  if (isReleaseProvider(row.gitProvider)) {
    const pinned = (row.releaseSource as ReleaseSource | null)?.pinnedVersion;
    return latest?.releaseVersion ?? pinned ?? null;
  }
  if (row.isApp && !row.gitOwner) {
    const services = await repos.service.listByProject(row.id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return []; });
    const svc = services.find((s) => s.exposed && s.image) ?? services.find((s) => s.image);
    const ref = svc?.image;
    if (ref) return ref.includes(":") ? (ref.split(":").pop() ?? null) : "latest";
  }
  return null;
}

function environmentSummary(
  p: Project,
  latestStatus?: string | null,
  primaryDomain?: string | null,
  version?: string | null,
) {
  return {
    id: p.id,
    name: p.environmentName,
    slug: p.environmentSlug,
    type: p.environmentType,
    gitBranch: p.gitBranch ?? "main",
    projectSlug: p.slug,
    activeDeploymentId: p.activeDeploymentId,
    latestDeploymentStatus: latestStatus ?? null,
    primaryDomain,
    // App axis: version instead of branch. Null for git projects.
    version: version ?? null,
    isApp: !!p.isApp,
    gitProvider: p.gitProvider ?? null,
  };
}

function selectDisplayProject(rows: Project[]): Project | null {
  if (rows.length === 0) return null;
  return rows.find((row) => row.environmentSlug === "production") ?? rows[0]!;
}

function selectProjectForBranch(rows: Project[], branch?: string | null): Project | null {
  if (rows.length === 0) return null;

  const normalizedBranch = branch?.trim();
  if (normalizedBranch) {
    const byBranch = rows.find((row) => row.gitBranch === normalizedBranch);
    if (byBranch) return byBranch;
  }

  return selectDisplayProject(rows);
}

async function findProjectByAppSlug(
  organizationId: string,
  slug: string,
  branch?: string | null,
): Promise<Project | null> {
  const app = await repos.projectGroup.findBySlugInOrg(organizationId, slug);
  if (app) {
    return selectProjectForBranch(await repos.project.listByGroup(app.id), branch);
  }

  return (await repos.project.findBySlugInOrg(organizationId, slug)) ?? null;
}

/**
 * The project that already has this name. One created before `slugifyProjectName` keeps its old
 * slug ("Café" is `caf`). Other names share that slug, so it only counts for the same name.
 */
async function findProjectByName(
  name: string,
  findBySlug: (slug: string) => Promise<Project | null | undefined>,
): Promise<Project | null> {
  const slug = slugifyProjectName(name);
  const oldSlug = slugify(name);
  const older = oldSlug === slug ? null : await findBySlug(oldSlug);
  if (older && slugifyProjectName(older.name) === slug) return older;
  return (await findBySlug(slug)) ?? null;
}

// ─── Ensure project (create or return existing) ─────────────────────────────

/** All project creators count groups under the same lock, including prebuilt uploads. */
export async function assertProjectQuota(
  organizationId: string, workspaceId?: string | null, serverId?: string | null,
  placement: ProjectPlacement = "compute",
): Promise<void> {
  if (!env.CLOUD_MODE || await isCustomerServer(organizationId, serverId)) {
    const { total } = await repos.projectGroup.listByOrganization(organizationId, {
      page: 1,
      perPage: 1,
    });
    if (total >= SYSTEM.PROJECTS.MAX_PER_USER) {
      throw new ValidationError(`Project limit reached (${SYSTEM.PROJECTS.MAX_PER_USER})`);
    }
    return;
  }

  await assertCloudProjectQuota(organizationId, workspaceId, placement);
}

/** Reserve the project-group row under one organization lock. Every new group,
 * including clones and imports, must count before another creator can proceed. */
export async function withProjectCreationLock<T>(organizationId: string, create: () => Promise<T>): Promise<T> {
  if (!env.CLOUD_MODE) return create();
  const { createProvisionLock } = await import("../../lib/provision-lock");
  return createProvisionLock(`cloud:project-quota:${organizationId}`).run(create);
}

/** Validate the selected upload before either project write path can save
 * settings, create service rows or restore masked Compose values. */
function prepareProjectUpload(
  data: EnsureProjectBody,
  organizationId: string,
  ctx: RequestContext | undefined,
  project: Project | null,
) {
  const upload = projectUploadSession(
    data.uploadSessionId, ctx?.organizationId === organizationId ? ctx : undefined,
    project, data.serverId ?? project?.serverId ?? undefined,
  );
  if (upload && env.CLOUD_MODE) data = { ...data, serverId: upload.serverId };
  if (upload?.artifactUpload) {
    selectedArtifact(upload);
    assertArtifactTarget();
    if (project) assertArtifactProject(project);
    if (data.gitProvider !== "upload" || data.framework !== "docker" || data.localPath ||
        data.gitRepo || data.gitOwner || data.composePath || data.releaseSource ||
        (data.projectType && data.projectType !== "docker") ||
        data.services?.length || data.monorepoApps?.length || managedDestination(data) ||
        (upload.serverId && upload.serverId !== (data.serverId ?? project?.serverId)))
      throw new ConflictError("Choose a single Docker upload project on the selected server.");
  }
  return { data, upload };
}

export async function ensureProject(data: EnsureProjectBody, organizationId: string, ctx?: RequestContext, options?: { mustCreate: true }) {
  assertUniqueMonorepoNames(data);
  const nameSlug = slugifyProjectName(data.name);
  const desiredSlug = data.slug || nameSlug;

  let project: Project | null = null;
  if (data.projectId) {
    project = (await repos.project.findById(data.projectId)) ?? null;
    assertResourceInOrg(project, "Project", organizationId, data.projectId);
  }

  if (!project) {
    project = await findProjectByName(data.name, (slug) =>
      findProjectByAppSlug(organizationId, slug, data.gitBranch),
    );
  }
  if (!project && desiredSlug !== nameSlug) {
    project = await findProjectByAppSlug(organizationId, desiredSlug, data.gitBranch);
  }
  if (project && project.organizationId !== organizationId) {
    throw new NotFoundError("Project", data.projectId ?? desiredSlug);
  }
  if (project?.staticPublisherKey) throw staticUploadProjectError();
  const source = prepareProjectUpload(data, organizationId, ctx, project);
  data = source.data;
  if (project?.providerImport)
    throw new ConflictError(
      "This project is linked to a provider. Choose a different project name.",
    );
  // First review consumes the server-only flag. A subsequent correction must
  // name the saved selections, so a stale tab cannot replace another review.
  const savedWorker = project?.cloudflareRelease;
  const expected = data.expectedWorkerDraft;
  const matchesDraft =
    savedWorker &&
    (expected
      ? sameManagedDestination(
          managedDestination({ cloudflareRelease: savedWorker })!,
          managedDestination({ cloudflareRelease: expected })!,
        ) && savedWorker.entrypoint === expected.entrypoint
      : savedWorker.reviewRequired);
  // A linked project can renew only its approval. Keep the same script,
  // account and resource selections, including after a failed pre-upload build.
  const nextWorker = data.cloudflareRelease;
  const renewing = !!(
    expected &&
    savedWorker?.linkedWorker &&
    nextWorker?.linkedWorker &&
    savedWorker.linkedWorker.name === nextWorker.linkedWorker.name &&
    savedWorker.entrypoint === nextWorker.entrypoint &&
    sameManagedDestination(
      managedDestination({ cloudflareRelease: savedWorker })!,
      managedDestination({
        cloudflareRelease: { ...nextWorker, linkedWorker: savedWorker.linkedWorker },
      })!,
    )
  );
  const workerDraft =
    project &&
    savedWorker &&
    matchesDraft &&
    (renewing || (data.expectDraft && !savedWorker.linkedWorker && !nextWorker?.linkedWorker)) &&
    data.projectId === project.id &&
    project.framework === "cloudflare-worker" &&
    data.framework === "cloudflare-worker" &&
    nextWorker?.kind === "node" &&
    !data.awsRelease &&
    !data.serverId &&
    nextWorker.credentialId === savedWorker.credentialId
      ? savedWorker
      : undefined;
  if (expected && !workerDraft)
    throw new ConflictError("Worker draft changed. Reload before reviewing resources.");
  if (
    !workerDraft &&
    project &&
    (managedDestination(data) || (managedDestination(project) && data.serverId))
  ) {
    const existing = managedDestination(project);
    const next = managedDestination(data);
    if (!existing || !next || !sameManagedDestination(existing, next) || existing.entrypoint !== next.entrypoint)
      throw new ConflictError("This project already has a different destination. Choose a new project name.");
  }
  // Slug and branch alone can match a Worker from another repository or
  // monorepo app. Never merge a fresh import into that project's settings.
  if (
    project?.cloudflareRelease &&
    !data.projectId &&
    (project.framework === "cloudflare-worker" ||
      normalizeFramework(data.framework) === "cloudflare-worker")
  ) {
    const sameRepo = matchesProjectRepository(project, {
      provider: data.gitProvider,
      namespace: data.gitOwner ?? null,
      name: data.gitRepo ?? null,
    });
    const sameRoot =
      normalizeProjectRootDirectory(project.rootDirectory ?? "") ===
      normalizeProjectRootDirectory(data.rootDirectory);
    if (!sameRepo || !sameRoot)
      throw new ConflictError("This Worker uses a different source. Choose a new project name.");
  }
  if (project && options?.mustCreate)
    throw new ConflictError("A project with this name already exists. Choose another name for the import.");
  // A second tab may have deployed while this wizard was open. Check the
  // actual project before applying first-deployment settings or service rows.
  if (data.expectDraft && (!project || !data.projectId || project.activeDeploymentId ||
    project.deletionInProgress || project.deletedAt || await repos.deployment.findLatestByProject(project.id))) {
    throw new ConflictError("This project is no longer a draft. Reopen it to review the current settings.");
  }
  if (project?.workspaceId && data.serverId && data.serverId !== project.serverId) throw new AppError(
    "This project belongs to another execution target. Move its data explicitly before changing workspaces.", 409, "CLOUD_WORKSPACE_TARGET_CONFLICT");
  if (data.deploymentEnvironment !== undefined) {
    // Source deployments ensure config before asking for build access. Reject a
    // preview aimed at production here too, before overwriting services/config
    // or leaving a newly created production project behind after the refusal.
    resolveDeploymentEnvironment(
      project ?? { id: desiredSlug, environmentType: "production" },
      data.deploymentEnvironment,
    );
  }
  let created = false;

  if (project) await assertProjectRoutingCapabilities(project, data.routingConfig);

  if (!project) {
    // No existing match → this ensure will create. Enforce the cap here too
    // (the folder-upload deploy flow reaches creation only through ensure).
    project = await createProductionProject(data, desiredSlug, organizationId, ctx?.tokenScope ?? undefined, ctx);
    created = true;
  } else {
    const update: Record<string, unknown> = {};
    if (workerDraft) {
      const { requireOrganizationAdmin } = await import("../../lib/organization-authorization");
      if (!ctx)
        throw new ValidationError("Review Worker resources as an organization administrator.");
      await requireOrganizationAdmin(ctx);
      await authorizeHostingPlacement(
        ctx,
        organizationId,
        data,
        projectToClass(project).workload,
        renewing ? { projectId: project.id } : undefined,
      );
      update.cloudflareRelease = data.cloudflareRelease;
    }
    if (project.awsRelease && data.awsRelease) {
      if (data.awsRelease.kind === "compose") {
        await validateComposeImport(data);
        await authorizeHostingPlacement(
          ctx,
          organizationId,
          data,
          projectToClass(project).workload,
        );
      }
      const { buildSize, buildCache, pageCache, compose } = data.awsRelease;
      update.awsRelease = { ...project.awsRelease,
        ...(compose && data.awsRelease.kind==="compose" && {compose}),
        ...(buildSize !== undefined && { buildSize }),
        ...(buildCache !== undefined && { buildCache }),
        ...(pageCache !== undefined && { pageCache }),
      };
    }
    if (data.framework !== undefined) update.framework = normalizeFramework(data.framework);
    if (data.packageManager !== undefined) update.packageManager = data.packageManager;
    if (data.installCommand !== undefined) update.installCommand = data.installCommand;
    if (data.runtimeInstallCommand !== undefined) update.runtimeInstallCommand = data.runtimeInstallCommand?.trim() || null;
    if (data.buildCommand !== undefined) update.buildCommand = data.buildCommand;
    if (data.outputDirectory !== undefined) update.outputDirectory = data.outputDirectory;
    if (data.productionPaths !== undefined) update.productionPaths = data.productionPaths;
    if (data.volumes !== undefined) update.volumes = data.volumes;
    if (data.rootDirectory !== undefined) update.rootDirectory = data.rootDirectory;
    if (data.composePath !== undefined) update.composePath = normalizeComposePath(data.composePath);
    if (data.startCommand !== undefined) update.startCommand = data.startCommand;
    if (data.releaseCommands !== undefined) update.releaseCommands = data.releaseCommands;
    if (data.roles !== undefined) update.roles = validateRoles(data.roles);
    if (data.buildImage !== undefined) update.buildImage = data.buildImage;
    Object.assign(update, runtimeProjectUpdate(project, data));
    assertRuntimeVersionTarget({ ...project, ...data, ...update });
    if (data.port !== undefined) update.port = data.port;
    // Workload axis (workloadType / hasServer / productionMode) — one choke
    // point keeps the three columns in lockstep (issue #538). Only written when
    // the caller touched the axis.
    const wl = resolveWorkloadColumns({
      workloadType: data.workloadType,
      hasServer: data.hasServer,
      productionMode: data.productionMode as ProductionMode | undefined,
    });
    if (wl) {
      update.workloadType = wl.workloadType;
      update.hasServer = wl.hasServer;
      update.productionMode = wl.productionMode;
    }
    if (data.sourceKind !== undefined) update.sourceKind = data.sourceKind;
    if (data.buildKind !== undefined) update.buildKind = data.buildKind;
    if (data.hasBuild !== undefined) update.hasBuild = data.hasBuild;
    if (data.projectType === "monorepo" && data.monorepoWorkspace !== undefined) {
      update.workspacePrepareCommand = data.monorepoWorkspace.prepareCommand ?? null;
    }
    if (data.cloudStaticHosting !== undefined) update.cloudStaticHosting = data.cloudStaticHosting;
    if (data.routingConfig !== undefined) update.routingConfig = data.routingConfig;
    if (data.slug !== undefined && data.slug !== project.slug) {
      const existingProject = await repos.project.findBySlugInOrg(organizationId, data.slug);
      if (existingProject && existingProject.id !== project.id) {
        throw new ConflictError(`Project slug "${data.slug}" already exists`);
      }

      const existingApp = await repos.projectGroup.findBySlugInOrg(organizationId, data.slug);
      if (existingApp && existingApp.id !== project.groupId) {
        throw new ConflictError(`Project slug "${data.slug}" already exists`);
      }

      update.slug = data.slug;
    }
    if (data.gitBranch !== undefined && (data.projectId || !project.gitBranch)) {
      update.gitBranch = data.gitBranch;
    }
    if (data.localPath !== undefined) {
      const safePath = data.localPath && !env.CLOUD_MODE ? data.localPath : null;
      update.localPath = safePath;
      if (safePath) {
        update.gitProvider = "local";
        update.gitUrl = null;
      }
    }
    if (data.rollbackWindow !== undefined) {
      update.rollbackWindow =
        data.rollbackWindow === null ? null : normalizeRollbackWindow(data.rollbackWindow);
    }

    let incomingCommandOwner: "project" | "services" | undefined;
    if (data.projectType === "monorepo" && data.monorepoApps?.length) {
      incomingCommandOwner = data.monorepoApps.some((app) => app.enabled !== false)
        ? "services" : "project";
    } else if (data.projectType === "services" && data.services?.length) {
      incomingCommandOwner = "services";
    }
    await assertProjectBuildUpdate(project, update, incomingCommandOwner);

    // Validate explicit route changes before saving any of the accompanying
    // field edits. In particular, ensure must not silently accept a refused URL.
    const nextRoutes = data.publicEndpoints !== undefined || update.slug !== undefined || update.port !== undefined
      ? await prepareProjectRouteState(project, {
          nextPublicEndpoints: data.publicEndpoints,
          slug: typeof update.slug === "string" ? update.slug : project.slug,
        })
      : null;
    if (data.services?.length) {
      const routes = composeEndpointChanges(data.services, await repos.service.listByProject(project.id));
      await assertFreeEndpointsAllowed(organizationId, [
        ...routes.endpoints, ...(nextRoutes?.publicEndpoints ?? []),
      ], {
        capability: "managed-compose-domains", workspaceId: project.workspaceId,
        knownHostnames: [...routes.knownHostnames, ...(nextRoutes?.projectDomains ?? []).map(domain => domain.hostname)],
      });
    }

    if (Object.keys(update).length > 0) {
      await persistProjectFields(project.id, update, workerDraft);
    }

    // Surface an explicit route failure; incidental port re-sync remains
    // best-effort and will be retried on the next deploy.
    if (nextRoutes) {
      try {
        await persistProjectRouteState(project.id, nextRoutes.publicEndpoints, nextRoutes.projectDomains);
      } catch (err) {
        if (data.publicEndpoints !== undefined || update.slug !== undefined) throw err;
        errorDiagnostics.warn("platform/engine/modules/projects/project-crud.service", `[ensureProject] route sync failed (non-fatal): ${safeErrorMessage(err)}`, err);
      }
    }

    if (
      project.groupId &&
      typeof update.slug === "string" &&
      project.environmentSlug === "production"
    ) {
      await repos.projectGroup.update(project.groupId, { slug: update.slug });
    }

    // Re-sync monorepo sub-apps if the request carries them. The sync method
    // is idempotent - adds new rows, updates existing, removes stale ones.
    await persistMonorepoApps(project.id, data);
  }

  // Compose services, for BOTH branches (createProductionProject handles the
  // monorepo shape internally; this one shape is persisted in one place).
  await persistComposeServices(project, data, source.upload);

  return { success: true, project_id: project.id, created };
}

// ─── List projects ───────────────────────────────────────────────────────────

/**
 * List projects in scope, one display row per project app.
 *
 * Drives off `project` directly (not `project_app`) so the list and the detail
 * endpoint (`getProject`) agree on what's visible. The previous implementation
 * filtered apps first, which hid projects whose `project_app` row had been
 * soft-deleted while the project itself was still alive - a state the detail
 * endpoint happily returned, leaving the project reachable by URL but absent
 * from every listing.
 */
export async function listProjects(
  organizationId: string,
  opts?: { page?: number; perPage?: number; gitProvider?: string; canRead?: (projectId: string) => Promise<boolean> },
) {
  const page = opts?.page ?? 1;
  const perPage = opts?.perPage ?? 20;

  const byGroup = new Map<string, Project[]>();
  // Scan in batches without dropping organizations with more than 1,000 rows.
  // Authorization must precede grouping, display selection, and public totals.
  const batchSize = 1000;
  for (let batch = 1; ; batch++) {
    const result = await repos.project.listByOrganization(organizationId, { page: batch, perPage: batchSize });
    for (const p of result.rows) {
      if (opts?.gitProvider && p.gitProvider !== opts.gitProvider) continue;
      if (opts?.canRead && !(await opts.canRead(p.id))) continue;
      const list = byGroup.get(p.groupId) ?? [];
      list.push(p);
      byGroup.set(p.groupId, list);
    }
    if (result.rows.length < batchSize || batch * batchSize >= result.total) break;
  }

  const displays = Array.from(byGroup.values())
    .map(selectDisplayProject)
    .filter((p): p is Project => !!p)
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));

  const start = (page - 1) * perPage;
  const rows = displays.slice(start, start + perPage);
  if (rows.some(p => p.isApp && p.appTemplateId === "webmail")) {
    const orders = await repos.managedMail.orders(organizationId);
    const linked = new Set(orders.filter(row => row.orderState === "funded" && row.placement === "dedicated")
      .map(row => row.order?.webmailProjectId));
    return { rows: rows.map(p => linked.has(p.id) ? { ...p, managedMailApp: true } : p), total: displays.length, page, perPage };
  }
  return { rows, total: displays.length, page, perPage };
}

// ─── Get single project ──────────────────────────────────────────────────────

export async function getProject(projectId: string, organizationId: string) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);
  return enrichProject(p);
}

// ─── Create project ──────────────────────────────────────────────────────────

/** @scope org — only reads organizationId as a DB key. */
export async function createProject(data: EnsureProjectBody, organizationId: string, access?: { tokenId: string }, ctx?: RequestContext) {
  assertUniqueMonorepoNames(data);
  const slug = slugifyProjectName(data.name);

  const existing = await findProjectByName(data.name, (s) =>
    findProjectByAppSlug(organizationId, s),
  );
  if (existing) throw new ConflictError(`Project slug "${existing.slug}" already exists`);

  // installationId is resolved server-side inside createProductionProject, which
  // both creating entry points share — see the comment there.
  const source = prepareProjectUpload(data, organizationId, ctx, null);
  const p = await createProductionProject(source.data, slug, organizationId, access, ctx);
  // Keep create and ensure on the same compose persistence helper. Most create
  // callers carry no services and this is a no-op; scanner-backed local imports
  // carry the canonical unmasked rows and must materialize them immediately.
  await persistComposeServices(p, source.data, source.upload);

  return enrichProject(p);
}

// ─── Update project ──────────────────────────────────────────────────────────

/**
 * Re-emit the complete live route surface in its required last-writer order.
 * Project-level rows establish the base vhosts; service/composite/fan-out
 * registrations then replace only the hostnames whose richer topology they own.
 * Both halves are best-effort because the project edit is already persisted.
 */
async function reapplyCompleteProjectRouting(
  project: Project,
  previousHostnames: string[],
  options?: Parameters<typeof reapplyProjectLiveRoutes>[2],
) {
  const warnings: string[] = [];
  const onWarning = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message);
    options?.onWarning?.(message);
  };
  await reapplyProjectLiveRoutes(project, previousHostnames, { ...options, onWarning }).catch((err) => {
    const message = safeErrorMessage(err);
    errorDiagnostics.warn("platform/engine/modules/projects/project-crud.service", `[updateProject] project route re-apply failed: ${message}`, err);
    onWarning(message);
  });
  await applyProjectRouting(project.id, { onWarning }).catch((err) => {
    const message = safeErrorMessage(err);
    errorDiagnostics.warn("platform/engine/modules/projects/project-crud.service", `[updateProject] service/topology route re-apply failed: ${message}`, err);
    onWarning(message);
  });
  if (warnings.length) {
    await markRoutingWarning((await findActiveDeployment(project)) ?? null, warnings.join("\n"));
  }
  return warnings;
}

export async function updateProject(
  projectId: string,
  data: TUpdateProjectBody,
  organizationId: string,
) {
  const changesRouting =
    data.publicEndpoints !== undefined ||
    data.port !== undefined ||
    data.routeStrategy !== undefined ||
    data.routingConfig !== undefined;
  if (!changesRouting) return updateProjectUnlocked(projectId, data, organizationId);

  // Authorize before admission. Preparation, domain-row persistence and live
  // application share the existing project lock, so concurrent edits cannot
  // interleave the two sides of a canonical redirect. Nested live writers reuse it.
  const project = await repos.project.findById(projectId);
  assertResourceInOrg(project, "Project", organizationId, projectId);
  // Keep definitive capability refusals ahead of Cloud activity admission;
  // the writer revalidates the current project again after acquiring the lock.
  await assertProjectRoutingCapabilities(project, data.routingConfig);
  return withProjectRuntimeLock(projectId, () =>
    updateProjectUnlocked(projectId, data, organizationId),
  );
}

async function updateProjectUnlocked(
  projectId: string,
  data: TUpdateProjectBody,
  organizationId: string,
) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);

  if (p.providerImport) throw new ConflictError("Linked projects are read-only.");
  if (p.staticPublisherKey && Object.keys(data).some(key => key !== "name" && key !== "iconUrl"))
    throw staticUploadProjectError();
  // Shared route validation covers custom hostnames and scoped free-domain
  // allowances before any accompanying project fields are written.
  await assertProjectRoutingCapabilities(p, data.routingConfig);
  const nextRoutes = data.publicEndpoints !== undefined
    ? await prepareProjectRouteState(p, { nextPublicEndpoints: data.publicEndpoints })
    : null;

  // SECURITY (mass-assignment): pick ONLY the allow-listed editable fields from
  // the (unvalidated, type-cast) request body. A raw `{ ...data }` spread let a
  // project:write caller write arbitrary project columns — e.g. activeDeploymentId
  // (repoint this project at another org's deployment → cross-tenant logs/container
  // controls) or organizationId. Unknown/internal keys are dropped here.
  const raw = data as Record<string, unknown>;
  const update: Record<string, unknown> = {};
  for (const key of PROJECT_UPDATE_KEYS) {
    // Repo identity is set ONLY by the validated linker (linkProjectRepo, POST
    // /git/link) — never this generic editor. A raw PATCH here would repoint a
    // project at another repo with no branch/installation/webhook validation and
    // no sibling fan-out. gitUrl is derived by the linker, so it's not set here
    // either (deriving it from an owner/repo we don't apply would desync it).
    if (GIT_SOURCE_IDENTITY_KEYS.has(key)) continue;
    if (PROJECT_IDENTITY_KEYS.has(key)) continue;
    if (raw[key] !== undefined)
      update[key] = key === "framework" ? normalizeFrameworkEdit(raw[key]) : raw[key];
  }
  if (data.iconUrl !== undefined) {
    const iconUrl = typeof data.iconUrl === "string" ? data.iconUrl.trim() || null : data.iconUrl;
    if (iconUrl !== null && !isImageUrl(iconUrl)) throw new ValidationError("Icon URL must be an HTTP or HTTPS URL without credentials.");
    update.iconUrl = iconUrl;
  }
  Object.assign(update, runtimeProjectUpdate(p, update));
  assertRuntimeVersionTarget({ ...p, ...update });
  await assertProjectBuildUpdate(p, update);
  if (data.runtimeInstallCommand !== undefined)
    update.runtimeInstallCommand = data.runtimeInstallCommand?.trim() || null;
  // A rename changes the DISPLAY NAME only — `slug` is deliberately NOT
  // recomputed. The slug is this project's infrastructure identity, not a label:
  // it names the `openship-<slug>` docker network, the `openship-<slug>-<svc>`
  // service containers, the `openship-<slug>-<vol>` named volumes
  // (scopeVolumeBinds), the monorepo app row (matched by `service.name ===
  // project.slug`), and it seeded the free `<slug>.opsh.io` hostname. Writing a
  // new slug here moved the LIVE public URL (deregistering the old hostname)
  // while the running containers kept the old name — and the next deploy then
  // recreated them under the new slug against brand-new EMPTY volumes. The URL
  // stays editable on its own terms in the Domains tab.
  //
  // The collision check stays: the slug namespace remains reserved per org, so
  // names can't silently converge (same rule as createProject).
  if (data.name && data.name !== p.name) {
    const existing = await findProjectByName(data.name, (slug) =>
      repos.project.findBySlugInOrg(organizationId, slug),
    );
    if (existing && existing.id !== projectId) {
      throw new ConflictError(`Project slug "${existing.slug}" already exists`);
    }
  }

  if (data.rollbackWindow !== undefined) {
    update.rollbackWindow =
      data.rollbackWindow === null ? null : normalizeRollbackWindow(data.rollbackWindow);
  }

  // The body is type-cast, not runtime-validated (see PROJECT_UPDATE_KEYS note),
  // so reject a garbage routeStrategy before it reaches the column. Invalid
  // values would coerce to loopback-port at read time anyway; failing loudly
  // keeps the persisted value meaningful.
  if (
    update.routeStrategy !== undefined &&
    !["auto", "loopback-port", "container-ip"].includes(update.routeStrategy as string)
  ) {
    throw new ValidationError("routeStrategy must be 'auto', 'loopback-port', or 'container-ip'");
  }

  // ── monorepoSharedPaths validation ──────────────────────────────────
  // Reject any prefix that overlaps an existing service's rootDirectory:
  // configuring `packages/` as a shared path when `packages/web` is a
  // deployable service would force-rebuild every service on every push
  // to web (defeating the point of smart per-service deploys).
  if (data.monorepoSharedPaths !== undefined && data.monorepoSharedPaths !== null) {
    const normalize = (s: string) => s.trim().replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
    const prefixes = data.monorepoSharedPaths.map(normalize).filter((s) => s.length > 0);
    if (prefixes.length > 0) {
      const services = await repos.service.listByProject(projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return []; });
      const serviceRoots = services
        .map((s) => normalize(s.rootDirectory ?? ""))
        .filter((s) => s.length > 0);
      const overlap = prefixes.find((prefix) =>
        serviceRoots.some(
          (root) =>
            root === prefix || root.startsWith(`${prefix}/`) || prefix.startsWith(`${root}/`),
        ),
      );
      if (overlap) {
        throw new ValidationError(
          `monorepoSharedPaths prefix "${overlap}" overlaps an existing service rootDirectory — a shared-path force would defeat smart per-service deploys`,
        );
      }
    }
    // Normalize empty → null so the change detector's null-check fires.
    update.monorepoSharedPaths = prefixes.length > 0 ? data.monorepoSharedPaths : null;
  }

  // ── defaultRollbackStrategy ────────────────────────────────────────
  if (data.defaultRollbackStrategy !== undefined) {
    if (data.defaultRollbackStrategy !== "git" && data.defaultRollbackStrategy !== "snapshot") {
      throw new ValidationError(`defaultRollbackStrategy must be "git" or "snapshot"`);
    }
    update.defaultRollbackStrategy = data.defaultRollbackStrategy;
  }

  // ── internalAlias (single-app east-west hostname) ──────────────────
  // Normalize to a DNS label; empty/null clears it back to the default
  // `<slug>` alias. Reject an entry that carries no usable characters so a
  // garbage value never becomes the misleading `"service"` fallback.
  if (data.internalAlias !== undefined) {
    if (data.internalAlias === null || String(data.internalAlias).trim() === "") {
      update.internalAlias = null;
    } else {
      const alias = normalizeAliasStrict(String(data.internalAlias));
      if (!alias) {
        throw new ValidationError("internalAlias must contain at least one letter or digit");
      }
      // Reject an internalAlias that collides with a sidecar service's name or
      // custom alias on this project's network (embedded DNS is first-match).
      // Skip the check on a no-op re-save of the current value so a value that
      // already coexists stays editable. Not checked against the project's own
      // slug: internalAlias == slug is the same single-app container answering to
      // both names, not a collision. Runs BEFORE repos.project.update below.
      if (alias !== normalizeAliasStrict(p.internalAlias)) {
        const siblings = await repos.service.listByProject(projectId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return []; });
        if (aliasConflictsWithSiblings(alias, siblings)) {
          throw new ValidationError(
            "internalAlias collides with a service name or alias on this project",
          );
        }
      }
      update.internalAlias = alias;
    }
  }

  await persistProjectFields(projectId, update);

  // Reconcile routes AFTER persisting the project (best-effort) — a route-sync
  // failure must not discard the field edits already committed; the next deploy
  // re-syncs. Same ordering as updateOptions.
  // Whether the per-domain re-apply below runs. Read again by the routingConfig branch,
  // which must not add a SECOND concurrent writer to the same vhost.
  // No slug term: the slug is immutable here (PROJECT_IDENTITY_KEYS), so a rename
  // never re-syncs routes — which is the point. Its hostname is edited as a domain.
  const routesReapplied =
    data.publicEndpoints !== undefined ||
    update.port !== undefined ||
    (update.routeStrategy !== undefined && update.routeStrategy !== p.routeStrategy);
  if (routesReapplied) {
    // Snapshot the live hostnames before the sync so re-application can tear
    // down any the edit drops — AND so the free-cloud gate only fires for
    // NET-NEW free routes.
    const beforeState = nextRoutes ?? await resolveProjectRouteState(p).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return null; });
    const previousHostnames = beforeState?.projectDomains.filter((d) => !d.operatorManagedOrigin).map((d) => d.hostname) ?? [];

    // Best-effort ONLY for an incidental re-sync (a port edit) — the field edit
    // is already committed and the next deploy re-syncs routes. But when the
    // caller EXPLICITLY sent publicEndpoints, the domain add/edit IS the
    // operation: swallowing a failure here would return success while nothing
    // was persisted (silent drop). Fail loudly so the real reason (e.g. a slug
    // conflict) surfaces to the user instead of a false success.
    try {
      if (nextRoutes) {
        await persistProjectRouteState(projectId, nextRoutes.publicEndpoints, nextRoutes.projectDomains);
      } else {
        await syncProjectRouteState(p, { slug: p.slug });
      }
    } catch (err) {
      if (data.publicEndpoints !== undefined) throw err;
      errorDiagnostics.warn("platform/engine/modules/projects/project-crud.service", `[updateProject] route sync failed (non-fatal): ${safeErrorMessage(err)}`, err);
    }

    // Re-apply the live route so a domain/port edit takes effect without a
    // redeploy. This MUST be awaited and serialized with teardown: a detached
    // SSH writer could otherwise start before DELETE, finish after DELETE, and
    // recreate a vhost after its project/orphan record was gone.
    await withLiveProjectRuntimeMutation(projectId, async (refreshed) => {
      // `managedEdgeSyncedByCaller`: the `syncProjectManagedEdge` below already
      // covers every managed hostname on the project, including the ones added by
      // this edit. Letting the re-apply sync them too raced its own follow-up —
      // two challenges for one target, the second resetting the first's token.
      const routeWarnings = await reapplyCompleteProjectRouting(refreshed, previousHostnames, {
        managedEdgeSyncedByCaller: true,
      });
      // A free (*.opsh.io) domain resolves only through Openship Cloud's edge.
      // reapplyProjectLiveRoutes handles the self-hosted OpenResty side; the
      // managed edge must be re-registered too or an edited/added free URL
      // 404s with no signal. Only meaningful once deployed (no live target
      // otherwise — the next deploy syncs). On failure this sets
      // meta.edgeUnsynced so the project surfaces "Retry routing" instead of
      // silently returning a dead URL.
      if (refreshed.activeDeploymentId) {
        await syncProjectManagedEdge(refreshed, organizationId, {
          markOnFailure: true,
          clearOnSuccess: routeWarnings.length === 0,
        }).catch((err) =>
          errorDiagnostics.warn("platform/engine/modules/projects/project-crud.service",
            `[updateProject] managed edge sync failed (non-fatal): ${safeErrorMessage(err)}`, err,
          ),
        );
      }
    });
  }

  // Editing the vercel.json routing (rewrites/redirects/headers) re-applies it to
  // the live deployment without a rebuild — the routing counterpart to the
  // domain/port re-sync above. Self-hosted → OpenResty, cloud → the Oblien edge;
  // best-effort internally.
  // Skipped when the block above already queued the complete ordered pass:
  // concurrent writers on one vhost can interleave snapshot/rollback, and the
  // loser may restore a file the winner already replaced.
  if (data.routingConfig !== undefined && !routesReapplied) {
    await withLiveProjectRuntimeMutation(projectId, async (forRouting) => {
      await reapplyCompleteProjectRouting(forRouting, []);
    });
  }

  if (p.groupId) {
    // The display name fans out to the group row so the app-level name stays in
    // step — it's what the on-server manifest records as `appName`
    // (openship-manifest-sync), which is how a re-scan recovers our own projects.
    // The group's SLUG deliberately does NOT move with it: same immutable identity
    // as the project's, and it's what `findProjectByAppSlug` resolves against.
    // Repo identity is owned by linkProjectRepo, which does its OWN group + sibling
    // propagation — the generic editor no longer sets git source, so it must not
    // fan it out either.
    if (typeof update.name === "string") {
      await repos.projectGroup.update(p.groupId, { name: update.name });
    }
  }
  const updated = await repos.project.findById(projectId);
  return enrichProject(updated!);
}

// ─── Project environments ───────────────────────────────────────────────────

export async function listProjectEnvironments(projectId: string, organizationId: string, canRead?: (projectId: string) => Promise<boolean>) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);

  const siblings = await repos.project.listByGroup(p.groupId);
  const rows = [];
  for (const row of siblings) if (!canRead || await canRead(row.id)) rows.push(row);
  const enriched = await Promise.all(
    rows.map(async (row) => {
      const [latest, primary] = await Promise.all([
        repos.deployment.findLatestByProject(row.id),
        repos.domain.getPrimaryByProject(row.id),
      ]);
      const version = await resolveEnvVersion(row, latest ?? null);
      return environmentSummary(row, latest?.status ?? null, primary?.hostname ?? null, version);
    }),
  );

  return enriched.sort((a, b) => {
    if (a.slug === "production") return -1;
    if (b.slug === "production") return 1;
    return a.name.localeCompare(b.name);
  });
}

export async function createProjectEnvironment(
  projectId: string,
  ctx: RequestContext,
  data: TCreateProjectEnvironmentBody,
) {
  const { userId, organizationId } = ctx;
  const base = await repos.project.findById(projectId);
  assertResourceInOrg(base, "Project", organizationId, projectId);
  if (base.staticPublisherKey) throw staticUploadProjectError();
  if (base.providerImport) throw new ConflictError("Linked projects are read-only.");
  const placement = await authorizeHostingPlacement(
    ctx,
    organizationId,
    base,
    projectToClass(base).workload,
  );
  if (base.workspaceId) {
    const { authorization } = await import("../../lib/authorization");
    const { requireWorkspaceServer } = await import("../../lib/cloud-workspace-scope");
    const server = await requireWorkspaceServer(organizationId, base.workspaceId);
    await authorization.authorize(ctx, serverWritePermission(server.id));
  }

  const environmentSlug = normalizeEnvironmentSlug(
    data.environmentSlug ?? data.environmentName,
    "development",
  );
  const environmentName = data.environmentName?.trim() || environmentNameFromSlug(environmentSlug);
  const environmentType =
    data.environmentType ?? (environmentSlug === "production" ? "production" : "development");

  const existing = (await repos.project.listByGroup(base.groupId)).find(
    (row) => row.environmentSlug === environmentSlug,
  );
  if (existing) {
    throw new ConflictError(`Environment "${environmentName}" already exists`);
  }

  const app = await repos.projectGroup.findById(base.groupId);
  const projectSlug = await uniqueProjectSlug(
    organizationId,
    environmentSlug === "production" ? base.slug : `${app?.slug ?? base.slug}-${environmentSlug}`,
  );

  let productionBranch = base.gitBranch ?? undefined;
  if (!productionBranch && environmentType === "production" && base.gitOwner && base.gitRepo) {
    // userId here is the actor who triggered the action — used to authorize
    // the GitHub call against their installation token.
    productionBranch = (await projectRepository(ctx, base).info()).default_branch;
  }

  const gitBranch =
    data.gitBranch?.trim() ||
    (environmentType === "production" ? (productionBranch ?? "main") : environmentSlug);

  if ((data.sourceMode ?? "branch") === "branch" && base.gitOwner && base.gitRepo && gitBranch) {
    const branch = await projectRepository(ctx, base).branch(gitBranch);
    if (!branch) {
      throw new ValidationError(
        `Branch "${gitBranch}" was not found for ${base.gitOwner}/${base.gitRepo}`,
      );
    }
  }

  const created = await repos.project.create(
    {
      organizationId,
      groupId: base.groupId,
      expectedCloudflareAccountId: placement?.cloudflareAccountId,
      // A sibling has its own script and resource approvals. Carry only the
      // account and runtime until an admin reviews the new branch.
      ...(base.cloudflareRelease && {
        cloudflareRelease:
          base.framework === "cloudflare-worker"
            ? {
                credentialId: base.cloudflareRelease.credentialId,
                kind: "node",
                reviewRequired: true,
              }
            : base.cloudflareRelease,
      }),
      ...(base.awsRelease && { awsRelease: base.awsRelease }),
      workspaceId: base.workspaceId,
      serverId: base.serverId,
      clusterId: base.clusterId,
      // The catalog-app marker is a property of the whole cluster, not one
      // environment — carry it to every sibling so a new env of a catalog app
      // (e.g. a "staging" Convex) stays an app, and the cluster never drops off
      // the Apps tab when its production env is removed. (Until the marker is
      // moved onto project_app itself; see the rename plan.)
      isApp: base.isApp,
      appTemplateId: base.appTemplateId,
      name: app?.name ?? base.name,
      slug: projectSlug,
      environmentName,
      environmentSlug,
      environmentType,
      localPath: base.localPath,
      gitProvider: app?.gitProvider ?? base.gitProvider,
      gitOwner: app?.gitOwner ?? base.gitOwner,
      gitRepo: app?.gitRepo ?? base.gitRepo,
      gitBranch,
      gitUrl: app?.gitUrl ?? base.gitUrl,
      installationId: app?.installationId ?? base.installationId,
      githubChecks: base.githubChecks,
      autoDeployCancelBuilds: base.autoDeployCancelBuilds,
      releaseSource: base.releaseSource,
      framework: base.framework,
      packageManager: base.packageManager,
      installCommand: base.installCommand,
      runtimeInstallCommand: base.runtimeInstallCommand,
      buildCommand: base.buildCommand,
      outputDirectory: base.outputDirectory,
      productionPaths: base.productionPaths,
      volumes: base.volumes,
      rootDirectory: base.rootDirectory,
      composePath: base.composePath,
      startCommand: base.startCommand,
      releaseCommands: base.releaseCommands,
      roles: base.roles,
      buildImage: base.buildImage,
      runtimeVersion: base.runtimeVersion,
      runtimeImage: base.runtimeImage,
      productionMode: base.productionMode,
      port: base.port,
      hasServer: base.hasServer,
      hasBuild: base.hasBuild,
      sourceKind: base.sourceKind,
      buildKind: base.buildKind,
      workloadType: base.workloadType,
      runtimeMode: base.runtimeMode,
      resources: base.resources,
      buildResources: base.buildResources,
      sleepMode: base.sleepMode,
      rollbackWindow: base.rollbackWindow,
      defaultRollbackStrategy: base.defaultRollbackStrategy,
      webhookId: null,
      webhookDomain: null,
      autoDeploy: base.autoDeploy,
    },
    ctx.tokenScope ?? undefined,
  );

  // NOTHING runs between the create above and this return, and that is the point.
  //
  // This used to derive a free subdomain for the new environment and then call
  // `assertFreeEndpointsAllowed` — AFTER `repos.project.create` had already
  // committed. On a Cloud-disconnected instance that gate throws, so the request
  // answered 400 while leaving a real environment row behind: the retry then hit
  // the `existing` check above ("already exists"), and a reload showed a
  // switchable, half-built environment with no routing. One failed click produced
  // three separate symptoms.
  //
  // `createProject` states the rule this violated, a few hundred lines up: gate
  // "BEFORE any group/project row is written … so a rejected create leaves nothing
  // behind". It also exempts exactly this case — "the auto-derived default is
  // deliberately NOT gated: that path must keep working on a self-hosted
  // instance" — which the old code ignored, refusing the operator over a domain
  // they never asked for.
  //
  // So an environment is now born with no endpoints, and routing arrives where it
  // arrives for every other workload: `build.service.ts` mints
  // `defaultFreeEndpoint(project)` on deploy and pushes it through
  // `syncProjectRouteState`, on the path that actually carries the Cloud and quota
  // gates. Deferring it makes the failure unreachable rather than handled.
  return environmentSummary(created);
}

// ─── Source drift ────────────────────────────────────────────────────────────

/**
 * Drift — "is what's running behind what the source offers?" — has two halves,
 * and they have nothing in common but the comparison:
 *
 *   UPSTREAM ("what does the source offer?")  network. GitHub branch HEAD, the
 *     newest release tag, a registry digest per service. Rate-limited, slow, and
 *     no local event tells us when it changes — it can only be POLLED, which is
 *     why `update_status` caches it and `updates:scan` refreshes it.
 *
 *   DEPLOYED ("what is actually running?")  local. The active deployment's row.
 *     Free to read, and mutated by seven different code paths (deploy success,
 *     rollback, reconcile, activate, clear, self-deploy, migrate).
 *
 * Only the upstream half is cached. Caching the deployed half is what produced
 * "update available a1b2c3d → e4f5g6h" on a project whose deployment list showed
 * it shipped e4f5g6h days earlier: the row froze mid-window, and of the seven
 * writers only one could ever have invalidated it. Deriving it on read makes
 * that whole class of staleness unrepresentable — no invalidation hook to
 * forget, because there is nothing local left to invalidate.
 *
 * The upstream half is cached UNDER THE SOURCE IDENTITY it was polled for — a
 * branch key, a release-source key, an image ref. Change the branch or the tag
 * and the cached answer stops matching the question (`upstreamMatchesSource`),
 * so the reader re-polls instead of comparing against another source's HEAD.
 * That's why editing a project's source needs no invalidation call: a cache keyed
 * by what it describes cannot be asked the wrong question.
 *
 * So: `resolveUpstreamDrift` (cache this) + `resolveDeployedDrift` (never cache)
 * + `evaluateDrift` (compare). This module owns the three primitives and knows
 * nothing about the cache; `updates.service` owns the storage and the freshness
 * policy, and is the one place any surface asks "is this project behind?".
 */

/**
 * The cacheable half. Every variant carries the source identity it was resolved
 * for, so a cached copy can be matched against the project's current source.
 * Commit carries the FULL sha, not a display prefix — a truncated value can't be
 * compared.
 */
export type UpstreamDrift =
  | { supported: false }
  | {
      supported: true;
      mode: "commit";
      /** `owner/repo#branch` this HEAD was read from. */
      key: string;
      latestSha: string | null;
      latestMessage: string | null;
    }
  | {
      supported: true;
      mode: "release";
      /** Fingerprint of the release source this version came from. */
      key: string;
      latestVersion: string | null;
      pinned: boolean;
    }
  | {
      supported: true;
      mode: "image";
      /** Image ref → the digest that tag resolved to. Keyed by ref, so a retagged
       *  service is a miss rather than a comparison against another tag's digest. */
      digestByRef: Record<string, string | null>;
    };

/** What `evaluateDrift` (and so `getProjectDrift`) hands back to callers. */
export type DriftStatus = Awaited<ReturnType<typeof evaluateDrift>>;

/** Which of the three drift shapes a project has, from local fields only. */
export function driftMode(p: Project): "commit" | "release" | "image" {
  if (isReleaseProvider(p.gitProvider)) return "release";
  if (p.appTemplateId === "openship") return "release";
  return p.gitOwner && p.gitRepo ? "commit" : "image";
}

/** Git branch a commit-source project tracks. */
export function projectBranch(p: Project): string {
  return p.gitBranch?.trim() || "main";
}

/** Source identity for a commit project — everything that determines its HEAD. */
export function commitSourceKey(p: Project): string {
  return `${p.gitOwner ?? ""}/${p.gitRepo ?? ""}#${projectBranch(p)}`;
}

/**
 * Source identity for a release project. Only the fields `resolveLatestVersion`
 * actually consults: change any of them and the cached version is a different
 * question's answer.
 */
export function releaseSourceKey(p: Project): string {
  if (!isReleaseProvider(p.gitProvider)) return `self:${p.appTemplateId ?? ""}`;
  const s = (p.releaseSource as ReleaseSource | null) ?? null;
  if (!s) return "none";
  return [
    s.mode,
    releaseArtifactKind(s),
    s.repo ?? "",
    s.versionUrl ?? "",
    s.pinnedVersion ?? "",
    s.imageTemplate ?? "",
  ].join("|");
}

/** An unanswered poll, without doing more I/O on an already stalled source. */
export function unresolvedUpstreamDrift(p: Project): UpstreamDrift {
  const mode = driftMode(p);
  if (mode === "commit") {
    return { supported: true, mode, key: commitSourceKey(p), latestSha: null, latestMessage: null };
  }
  if (mode === "release") {
    return {
      supported: true,
      mode,
      key: releaseSourceKey(p),
      latestVersion: null,
      pinned: Boolean(p.releaseSource?.pinnedVersion),
    };
  }
  return { supported: true, mode, digestByRef: {} };
}

/** One project's local half of drift, when a feed has already loaded it. */
export interface DriftRows {
  services: Service[];
  active: Deployment | undefined;
  serviceDeployments: ServiceDeployment[];
  inFlight: Deployment[];
}

/**
 * Load the local half for a whole feed with one query per table. Read per
 * project, it cost up to six queries each, on every dashboard page and twice
 * over: once for Updates and once for the issue counts.
 */
export async function loadDriftRows(projects: Project[]): Promise<Map<string, DriftRows>> {
  const imageProjects = projects.filter((p) => driftMode(p) === "image");
  const [inFlight, active, services] = await Promise.all([
    repos.deployment.listInFlightByProjects(projects.map((p) => p.id)),
    repos.deployment.findManyById(projects.flatMap((p) => p.activeDeploymentId ?? [])),
    repos.service.listByProjects(imageProjects.map((p) => p.id)),
  ]);
  const deployed = (p: Project) => activeDeploymentForProject(p, active.get(p.activeDeploymentId ?? ""));
  // Only load service rows after validating the parent deployment's ownership.
  const serviceDeployments = await repos.serviceDeployment.listByDeployments(
    imageProjects.flatMap((p) => deployed(p)?.id ?? []),
  );
  return new Map(
    projects.map((p) => {
      const deployment = deployed(p);
      return [
        p.id,
        {
          services: services.get(p.id) ?? [],
          active: deployment,
          serviceDeployments: (deployment && serviceDeployments.get(deployment.id)) ?? [],
          inFlight: inFlight.get(p.id) ?? [],
        },
      ];
    }),
  );
}

/** Image services whose upstream digest is worth resolving (image-only, enabled). */
async function imageServicesOf(p: Project, rows?: DriftRows) {
  const services = rows
    ? rows.services
    : await repos.service.listByProject(p.id).catch((diagnosticFailure) => {
        observeCaughtError(
          diagnosticFailure,
          "platform/engine/modules/projects/project-crud.service",
        );
        return [];
      });
  return services.filter((s) => s.image && !s.build && (s.enabled ?? true));
}

/**
 * Is there anything running to BE behind? Nothing to compare means drift is not a
 * question worth a network round-trip, so readers skip the poll entirely rather
 * than resolving a HEAD they'd only discard.
 *
 * The self-app qualifies without a deployment row: it reports the running API's
 * own version (see `resolveDeployedDrift`).
 */
export function hasDeployedSide(p: Project): boolean {
  return Boolean(p.activeDeploymentId) || p.appTemplateId === "openship";
}

/**
 * Does a previously-polled upstream still answer the question this project is
 * asking NOW? False for a repointed branch/repo, a swapped release source, a
 * retagged image — and for a project whose whole drift shape changed.
 *
 * This is what lets the cache carry no invalidation hooks: instead of every
 * source edit remembering to clear a row, the row simply stops matching and the
 * reader re-polls. Cheap (local fields; one indexed service read for image apps).
 */
export async function upstreamMatchesSource(
  p: Project,
  u: UpstreamDrift,
  rows?: DriftRows,
): Promise<boolean> {
  if (!u.supported || u.mode !== driftMode(p)) return false;
  if (u.mode === "commit") return u.key === commitSourceKey(p);
  if (u.mode === "release") return u.key === releaseSourceKey(p);
  // A watchdog can expire before even the local service read completes. An
  // empty map asserts no version for ANY ref; reuse that unknown answer only
  // for the short failed-poll backoff, rather than retrying on every page load.
  if (Object.keys(u.digestByRef).length === 0) return true;
  const services = await imageServicesOf(p, rows);
  if (services.length === 0) return false;
  // Every current ref must have been polled — a service added or retagged since
  // has no digest here, and guessing from a sibling's is how a retag reads as
  // "behind forever".
  return services.every((s) => Object.hasOwn(u.digestByRef, s.image!));
}

/**
 * Resolve the upstream half. `ctx` is only needed for the git-commit branch
 * (GitHub auth); release/image sources need none. A null ctx no longer means
 * "skip the check" — background sweeps pass an org-owner actor, see
 * `updates.service`.
 */
export async function resolveUpstreamDrift(
  ctx: RequestContext | null,
  p: Project,
): Promise<UpstreamDrift> {
  const mode = driftMode(p);

  if (mode === "release") {
    // Self-app + webmail ship from the oblien/openship release stream but carry
    // no releaseSource (they deploy via localPath/migration), so they'd otherwise
    // fall through to unsupported.
    if (!isReleaseProvider(p.gitProvider)) {
      const latestVersion = await resolveLatestReleaseTag(GITHUB_REPO).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return null; });
      return {
        supported: true,
        mode: "release",
        key: releaseSourceKey(p),
        latestVersion,
        pinned: false,
      };
    }
    const source = (p.releaseSource as ReleaseSource | null) ?? null;
    if (!source) return { supported: false };
    const latestVersion = source.pinnedVersion
      ? source.pinnedVersion.replace(/^v/i, "")
      : await resolveLatestVersion(source);
    return {
      supported: true,
      mode: "release",
      key: releaseSourceKey(p),
      latestVersion,
      pinned: Boolean(source.pinnedVersion),
    };
  }

  if (mode === "image") {
    // Repo-less services/app projects (n8n/Convex/…): image-tag/digest drift.
    const imageServices = await imageServicesOf(p);
    if (imageServices.length === 0) return { supported: false };
    const refs = [...new Set(imageServices.map((s) => s.image!))];
    const digestByRef: Record<string, string | null> = {};
    await Promise.all(
      refs.map(async (ref) => {
        digestByRef[ref] = await resolveLatestImageDigest(ref).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return null; });
      }),
    );
    return { supported: true, mode: "image", digestByRef };
  }

  const head = ctx
    ? await projectRepository(ctx, p).latestCommit(projectBranch(p)).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/project-crud.service"); return null; })
    : null;
  return {
    supported: true,
    mode: "commit",
    key: commitSourceKey(p),
    latestSha: head?.sha ?? null,
    latestMessage: head?.message ?? null,
  };
}

/** The live half, per mode. Local reads only — cheap enough to do on every read. */
type DeployedDrift =
  | { mode: "commit"; deployedSha: string | null }
  | { mode: "release"; currentVersion: string | null }
  | {
      mode: "image";
      deployedByService: Map<string, { ref?: string; digest?: string }>;
    };

/**
 * What's actually running. Mirrors `resolveUpstreamDrift`'s dispatch so the two
 * halves always describe the same source shape.
 */
export async function resolveDeployedDrift(
  p: Project,
  mode: "commit" | "release" | "image",
  rows?: DriftRows,
): Promise<DeployedDrift> {
  if (mode !== "image") {
    // A self-update without a release source tracks the running API version.
    const self = p.appTemplateId === "openship";
    if (mode === "release" && self && !isReleaseProvider(p.gitProvider))
      return { mode, currentVersion: readApiVersion() };

    const active = rows
      ? rows.active
      : await findActiveDeployment(p).catch((error) => {
          observeCaughtError(error, "platform/engine/modules/projects/project-crud.service");
          return undefined;
        });
    if (mode === "commit") return { mode, deployedSha: active?.commitSha ?? null };
    return { mode, currentVersion: active?.releaseVersion || (self ? readApiVersion() : null) };
  }

  const deployedByService = new Map<string, { ref?: string; digest?: string }>();
  if (p.activeDeploymentId) {
    const sds = rows
      ? rows.serviceDeployments
      : await listActiveServiceDeployments(p).catch((diagnosticFailure) => {
          observeCaughtError(
            diagnosticFailure,
            "platform/engine/modules/projects/project-crud.service",
          );
          return [];
        });
    for (const sd of sds) {
      deployedByService.set(sd.serviceId, {
        digest: sd.imageDigest ?? undefined,
        ref: sd.imageRef ?? undefined,
      });
    }
  }
  return { mode: "image", deployedByService };
}

/**
 * Compare a (possibly cached) upstream state against the live deployed state.
 *
 * Conservative by design: an unresolvable upstream (API failure, rate limit,
 * private registry) or a project with no successful deploy reports
 * `behind:false`, so we never show an "outdated" nudge we can't substantiate.
 */
export async function evaluateDrift(
  p: Project,
  upstream: UpstreamDrift,
  ctx?: RequestContext | null,
  includeChanges = false,
  rows?: DriftRows,
) {
  if (!upstream.supported) return { supported: false as const };
  // A cached upstream describes the source it was polled from. If the project has
  // since been repointed (different repo, branch, release source), it answers a
  // question we're no longer asking — treat it as unknown, not as drift.
  if (upstream.mode !== driftMode(p)) return { supported: false as const };

  const [deployed, inFlight] = await Promise.all([
    resolveDeployedDrift(p, upstream.mode, rows),
    rows ? rows.inFlight : repos.deployment.listInFlightByProject(p.id),
  ]);
  // Use the deployment admission query, including a worker still finishing after
  // cancellation/cutover. A terminal-looking row alone cannot re-enable Update.
  const active = inFlight.at(0);
  const inProgressDeploymentId = active?.id ?? null;

  if (upstream.mode === "commit" && deployed.mode === "commit") {
    const latestSha = upstream.key === commitSourceKey(p) ? upstream.latestSha : null;
    const { deployedSha } = deployed;
    // Not `!==`. The deployed sha is whatever the caller that triggered the deploy
    // supplied (an abbreviated `--commit`, a tag), so only a PROVABLE difference is
    // drift — otherwise a project deployed at `1eeaf76` is told a new commit
    // `1eeaf76` is available, forever. See compareCommitSha.
    let behind = compareCommitSha(latestSha, deployedSha) === "different";
    let changes;
    if (behind && ctx && deployedSha && latestSha) {
      const repository = projectRepository(ctx, p);
      const files = await compareForRouting(repository, deployedSha, latestSha);
      if (files) {
        // The feed only needs drift. Plan builds for the project view, using
        // this same authorized diff without returning paths or source content.
        const plan = includeChanges && !active
          ? await planCommitChanges(ctx, p, repository, deployedSha, latestSha, files)
          : undefined;
        behind = (plan?.impact ?? await resolveProjectChangeImpact(ctx, p, files, latestSha)).affected;
        if (behind && plan) {
          const { route } = plan;
          changes = {
            fileCount: files.length,
            scope: route.mode,
            builds: route.mode === "services" ? route.builds : [],
            updateRevision: route.mode === "services" ? route.revision : undefined,
          };
        }
      }
    }
    const latestInProgress = Boolean(
      active && (active.trigger === "update" || (behind && latestSha && active.commitSha === latestSha)),
    );
    return {
      supported: true as const,
      mode: "commit" as const,
      behind,
      latestInProgress,
      inProgressDeploymentId,
      branch: projectBranch(p),
      latestSha,
      latestMessage: latestSha ? upstream.latestMessage : null,
      deployedSha,
      ...(changes && { changes }),
    };
  }

  if (upstream.mode === "release" && deployed.mode === "release") {
    const latest = upstream.key === releaseSourceKey(p) ? upstream.latestVersion : null;
    const current = deployed.currentVersion;
    const behind = Boolean(latest && current && compareSemver(latest, current) > 0);
    const latestInProgress = Boolean(
      active && (active.trigger === "update" || (behind && latest && active.releaseVersion === latest)),
    );
    return {
      supported: true as const,
      mode: "release" as const,
      behind,
      latestInProgress,
      inProgressDeploymentId,
      latestVersion: latest,
      currentVersion: current,
      pinned: upstream.pinned,
    };
  }

  if (upstream.mode === "image" && deployed.mode === "image") {
    // The live service list, not the polled one: a service added, removed or
    // retagged since the poll must be reflected now, not at the next scan.
    const imageServices = await imageServicesOf(p, rows);
    if (imageServices.length === 0) return { supported: false as const };

    const services = imageServices.map((svc) => {
      const ref = svc.image!;
      const running = deployed.deployedByService.get(svc.id);
      // Keyed by the service's CURRENT ref — a retag since the poll is a miss.
      const latestDigest = Object.hasOwn(upstream.digestByRef, ref)
        ? upstream.digestByRef[ref]
        : null;
      const deployedDigest = running?.digest ||
        (running?.ref?.includes("@sha256:") ? digestSha(running.ref) : undefined);
      const current: UpdatableIdentity = {
        kind: "image",
        ref: running?.ref ?? ref,
        digest: deployedDigest,
      };
      const latest: UpdatableIdentity = {
        kind: "image",
        ref,
        digest: latestDigest ?? undefined,
      };
      return {
        serviceId: svc.id,
        name: svc.name,
        ref,
        deployedDigest: deployedDigest ?? null,
        latestDigest,
        // Fail-soft: a digest we couldn't resolve is not evidence of drift.
        behind: latestDigest ? isBehind(current, latest) : false,
        unknown: !deployedDigest || !latestDigest,
      };
    });
    return {
      supported: true as const,
      mode: "image" as const,
      behind: services.some((s) => s.behind),
      latestInProgress: active?.trigger === "update",
      inProgressDeploymentId,
      unverified: services.some((s) => s.unknown),
      services,
    };
  }

  return { supported: false as const };
}

// The composition of these three — for the project page's banner, the Apps tab,
// the home card and the issues feed alike — lives in `updates.service`
// (`getProjectDrift` / `listOrganizationUpdates`). There is deliberately no
// second entry point here: two compositions is how one surface starts answering
// "is this behind?" differently from another.

// ─── Git info ────────────────────────────────────────────────────────────────

export async function getGitInfo(projectId: string, organizationId: string) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);

  // Same one rule as the cards and the detail read.
  const { deployTarget } = await resolveProjectDeployTarget(p);

  return {
    domainWebhookAvailable: await canProxyProjectWebhooks(p),
    gitProvider: p.gitProvider,
    gitOwner: p.gitOwner,
    gitRepo: p.gitRepo,
    gitBranch: p.gitBranch,
    gitUrl: p.gitUrl,
    installationId: p.installationId,
    webhookId: p.webhookId,
    webhookDomain: p.webhookDomain,
    autoDeploy: p.autoDeploy,
    defaultRollbackStrategy: p.defaultRollbackStrategy,
    githubChecks: resolveGitHubDeploymentChecks(p.githubChecks),
    githubChecksDelivery: await repos.deploymentCheck.latestForProject(projectId, organizationId),
    deployTarget,
  };
}

/**
 * The delivery state of push auto-deploy for one project, from its stored
 * columns alone (no GitHub round trip).
 *
 * ONE resolver, because two surfaces answer "is auto-deploy wired up?": the
 * Source tab (`GET /:id/git`) and the project payload the Overview reads
 * (`GET /:id/info`). The Overview used to read the Source tab's slice, which is
 * only fetched when that tab mounts — so a project whose pushes really did
 * deploy rendered "auto-deploy off" on every cold load. Deriving it twice is how
 * the two would start disagreeing again.
 *
 * `webhookActive` is about the DELIVERY PATH, not the flag: `autoDeploy` alone
 * governs whether a received push deploys (webhook-push.ts filters on that
 * column), while this answers whether GitHub has somewhere to deliver it.
 */
export type ProjectWebhookState = {
  strategy: GitWebhookStrategy;
  webhookActive: boolean;
  installationInstalled: boolean;
  sharedWebhookId: string | null;
};

export async function resolveProjectWebhookState(
  organizationId: string,
  project: {
    id?: string;
    activeDeploymentId?: string | null;
    domainWebhookAvailable?: boolean;
    gitProvider?: string | null;
    gitOwner?: string | null;
    gitRepo?: string | null;
    webhookId?: string | null;
    webhookDomain?: string | null;
    autoDeploy?: boolean | null;
    deployTarget?: string | null;
  },
): Promise<ProjectWebhookState> {
  if (!project.gitOwner || !project.gitRepo)
    return { strategy: "none", webhookActive: false, installationInstalled: false, sharedWebhookId: null };
  const provider = projectGitProvider(project);
  let strategy = await provider.connections.strategy(project, organizationId);
  if (strategy === "domain") {
    const available = project.domainWebhookAvailable ?? (project.id && await canProxyProjectWebhooks({
      ...project, id: project.id, organizationId, activeDeploymentId: project.activeDeploymentId ?? null,
    }));
    if (available === false) strategy = "none";
  }

  // A native App strategy delivers pushes for every target through this
  // instance's App webhook. In cloud-proxy mode (non-App base strategy), only a
  // cloud-target project receives pushes through the SaaS App.
  let installationInstalled = false;
  if (project.gitOwner && (strategy === "app" || project.deployTarget === "cloud")) {
    installationInstalled = !!(await provider.connections.installation(organizationId, project.gitOwner));
  }

  // A webhook belongs to (owner, repo), so a sibling project in the org may own
  // the row that carries its id.
  let sharedWebhookId = project.webhookId ?? null;
  if (!sharedWebhookId && project.gitOwner && project.gitRepo) {
    sharedWebhookId = await findSharedWebhookId(organizationId, { provider: provider.id, namespace: project.gitOwner, name: project.gitRepo });
  }

  const webhookActive =
    strategy === "app"
      ? installationInstalled
      : strategy === "none"
        ? false
        : !!(project.autoDeploy && sharedWebhookId);

  return { strategy, webhookActive, installationInstalled, sharedWebhookId };
}

export async function setBranch(projectId: string, branch: string, organizationId: string) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);

  await repos.project.update(projectId, { gitBranch: branch });
  return { success: true, branch };
}

// ─── Build options ───────────────────────────────────────────────────────────

export async function updateOptions(
  projectId: string,
  options: Record<string, unknown>,
  organizationId: string,
) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);

  if (p.providerImport) throw new ConflictError("Linked projects are read-only.");
  if (p.staticPublisherKey) throw staticUploadProjectError();
  const update: Record<string, unknown> = {};
  if (options.awsBuildSize !== undefined || options.awsBuildCache !== undefined || options.awsPageCache !== undefined) {
    if (!p.awsRelease) throw new ValidationError("Choose an AWS destination.");
    if (options.awsBuildSize !== undefined && (!isAwsBuildSize(options.awsBuildSize) ||
        !supportsAwsBuildMachine({ ...p.awsRelease, buildSize: options.awsBuildSize })))
      throw new ValidationError("Choose a supported build machine for an AWS destination.");
    update.awsRelease = { ...p.awsRelease,
      ...(options.awsBuildSize !== undefined && { buildSize: options.awsBuildSize }),
      ...(options.awsBuildCache !== undefined && { buildCache: options.awsBuildCache }),
      ...(options.awsPageCache !== undefined && { pageCache: options.awsPageCache }),
    };
  }
  if (options.gitBranch !== undefined) {
    if (typeof options.gitBranch !== "string" || !options.gitBranch.trim() || options.gitBranch.length > 200) {
      throw new ValidationError("gitBranch must be a non-empty branch name of at most 200 characters");
    }
    update.gitBranch = options.gitBranch.trim();
  }
  if (options.autoDeployCancelBuilds !== undefined) {
    if (typeof options.autoDeployCancelBuilds !== "boolean")
      throw new ValidationError("autoDeployCancelBuilds must be a boolean");
    update.autoDeployCancelBuilds = options.autoDeployCancelBuilds;
  }
  if (options.githubChecks !== undefined) update.githubChecks = options.githubChecks;
  if (options.buildCommand !== undefined) update.buildCommand = options.buildCommand;
  if (options.installCommand !== undefined) update.installCommand = options.installCommand;
  if (typeof options.runtimeInstallCommand === "string" || options.runtimeInstallCommand === null) {
    update.runtimeInstallCommand = options.runtimeInstallCommand?.trim() || null;
  }
  if (options.outputDirectory !== undefined) update.outputDirectory = options.outputDirectory;
  if (options.productionPaths !== undefined) update.productionPaths = options.productionPaths;
  // Array-or-null only: the column feeds container mounts, and a string here
  // would land as a single nonsense bind. null restores the stack defaults.
  if (options.volumes !== undefined) {
    if (options.volumes !== null && !Array.isArray(options.volumes)) {
      throw new ValidationError("volumes must be an array of mount strings, or null");
    }
    update.volumes = options.volumes;
  }
  if (options.rootDirectory !== undefined) update.rootDirectory = options.rootDirectory;
  // String-or-null only. Empty/blank clears it: the settings form sends "" for a
  // blanked field, and no compose path means "go back to detecting the root".
  if (options.composePath !== undefined) {
    const composePath = options.composePath;
    if (composePath !== null && typeof composePath !== "string") {
      throw new ValidationError("composePath must be a string, or null");
    }
    update.composePath = normalizeComposePath(composePath);
  }
  if (options.startCommand !== undefined) update.startCommand = options.startCommand;
  // Array-or-null only, same rule as `volumes`: a bare string here would run as
  // one nonsense command between build and cutover, and a failure there fails the
  // deploy. null/[] turns the release phase off.
  if (options.releaseCommands !== undefined) {
    if (options.releaseCommands !== null && !Array.isArray(options.releaseCommands)) {
      throw new ValidationError("releaseCommands must be an array of commands, or null");
    }
    update.releaseCommands = options.releaseCommands;
  }
  if (options.roles !== undefined) update.roles = validateRoles(options.roles);
  if (options.productionPort !== undefined) update.port = options.productionPort;
  if (options.packageManager !== undefined) update.packageManager = options.packageManager;
  if (options.buildImage !== undefined) update.buildImage = options.buildImage;
  if (options.framework !== undefined) update.framework = normalizeFrameworkEdit(options.framework);
  // Workload axis — same single choke point as the update path above (#538).
  const optWorkload = resolveWorkloadColumns({
    workloadType: options.workloadType as string | null | undefined,
    hasServer: options.hasServer as boolean | undefined,
    productionMode: options.productionMode as ProductionMode | undefined,
  });
  if (optWorkload) {
    update.workloadType = optWorkload.workloadType;
    update.hasServer = optWorkload.hasServer;
    update.productionMode = optWorkload.productionMode;
  }
  if (options.sourceKind !== undefined) update.sourceKind = options.sourceKind;
  if (options.buildKind !== undefined) update.buildKind = options.buildKind;
  if (options.hasBuild !== undefined) update.hasBuild = options.hasBuild;
  // Runtime isolation mode (bare/docker) — editable in the Runtime tab; read by
  // buildConfigSnapshot so every deploy/redeploy respects the saved choice.
  // (Resources have their own dedicated path — projectsApi.setResources — so
  // we deliberately do NOT also write them here.)
  if (options.runtimeMode === "bare" || options.runtimeMode === "docker") {
    update.runtimeMode = options.runtimeMode;
  }

  Object.assign(update, runtimeProjectUpdate(p, options));
  assertRuntimeVersionTarget({ ...p, ...update });
  await assertProjectBuildUpdate(p, update);

  // Persist the canonical config FIRST, then reconcile routes (best-effort) on a
  // port change. Ordering the project write before route-sync means a route-sync
  // failure can't leave config unsaved — and the next deploy re-syncs routes.
  if (Object.keys(update).length > 0) {
    await repos.project.update(projectId, update);
  }

  if (update.port !== undefined) {
    await syncProjectRouteState(p, { slug: p.slug });
  }

  const updated = await repos.project.findById(projectId);
  return enrichProject(updated!);
}

// ─── Project deployments ─────────────────────────────────────────────────────

export async function listProjectDeployments(
  projectId: string,
  organizationId: string,
  opts?: import("@repo/core").DeploymentHistoryQuery,
) {
  // The project tab and global history share the same ownership checks and
  // presentation, including the active pointer used by snapshot badges/actions.
  const { listDeployments } = await import("../deployments/deployment.service");
  return listDeployments(organizationId, { ...opts, projectId });
}

// ─── Deployment session ──────────────────────────────────────────────────────

export async function getLatestDeploymentSession(projectId: string, organizationId: string) {
  const p = await repos.project.findById(projectId);
  assertResourceInOrg(p, "Project", organizationId, projectId);

  const active = await findActiveDeployment(p);
  if (!active) {
    return { session: null };
  }

  const session = await repos.deployment.findBuildSessionByDeploymentId(active.id);
  return {
    session: session
      ? {
          id: session.id,
          deploymentId: session.deploymentId,
          status: session.status,
          durationMs: session.durationMs,
        }
      : null,
  };
}
