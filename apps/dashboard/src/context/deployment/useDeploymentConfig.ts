"use client";

import { invalidateWorkerLink } from "./worker-changes";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { useState, useCallback, useEffect, useRef } from "react";
import type { EnvironmentVariable, FrameworkId } from "@/components/import-project/types";
import { deployApi, projectsApi, servicesApi, serviceKind } from "@/lib/api";
import { hasComposeSource } from "@/lib/project-application";
import { folderApi } from "@/lib/api/folder";
import type {
  PrepareProjectResponse,
  PrepareProjectSource,
  PrepareMonorepoApp,
} from "@/lib/api/deploy";
import type { Service } from "@/lib/api/services";
import { ApiError, getApiErrorCode, getApiErrorMessage } from "@/lib/api/client";
import { settingsApi } from "@/lib/api/settings";
import { systemApi } from "@/lib/api";
import type { BuildMode } from "@/lib/api/settings";
import {
  DEFAULT_GIT_PROVIDER,
  hasProjectRepository,
  managedHostingKind,
  supportsAwsBuildMachine,
  STACKS,
  runtimeNeedsInstall,
  getBuildImage,
  detectTier,
  resolveTierResources,
  toWorkloadType,
  type DeployTarget,
  type ResourceTier,
  type ResourceValues,
  type StackDefinition,
  type StackId,
  type WorkloadType,
} from "@repo/core";
import type {
  BuildStrategy,
  ComposeServiceInfo,
  DeploymentConfig,
  DeploymentModeSnapshot,
  MonorepoAppConfig,
  MonorepoWorkspaceConfig,
  PublicEndpoint,
} from "./types";
import {
  DEFAULT_CONFIG,
  createPublicEndpoint,
  ensurePublicEndpoints,
  normalizeComposeService,
  syncPublicEndpointState,
  usesServiceDeployment,
  workloadOf,
} from "./types";
import { awsComposeDefaults } from "./aws/compose";
import { buildSingleModeSnapshot, syncActiveModeSnapshot } from "./mode-config";
import { mergePreparedSourceEnv } from "./env-payload";
import { createProjectEnvEditState, type ProjectEnvEditState } from "@/lib/project-env-diff";
import { normalizeSubdomain } from "@/utils/subdomain";
import { useDefaultDomainType } from "@/context/CloudContext";

import { draftSourceKey } from "./draft-source";
import { monorepoAppFromScan, reconcileMonorepoApps, normalizeAppRoot } from "./monorepo-config";
import { snapshotComposeServices } from "./compose-service-payload";

type PersistedProject = Record<string, any> | null;

function projectPlacement(project: NonNullable<PersistedProject>) {
  const rawTarget = project.deployTarget;
  const savedTarget: DeployTarget | null =
    rawTarget === "cloud" ||
    rawTarget === "server" ||
    rawTarget === "local" ||
    rawTarget === "cluster" ||
    rawTarget === "aws" ||
    rawTarget === "cloudflare"
      ? rawTarget
      : null;
  const savedServerId = typeof project.serverId === "string" ? project.serverId : null;
  // Carried with the id, not derived later: the progress screens name the target
  // machine, and with only an id they fell back to the bare word "Server" — which
  // is the one fact a wizard-driven deploy can't recover from anything else on the
  // page. The API already resolves it (`server.name || server.sshHost`).
  const savedServerName =
    typeof project.serverName === "string" && project.serverName ? project.serverName : null;
  const savedWorkspaceId =
    typeof project.workspaceId === "string" ? project.workspaceId : undefined;
  const hasSavedServer =
    savedTarget === "server" || (savedTarget === "cloud" && !!savedWorkspaceId);
  const pendingLink =
    savedTarget === "cloudflare" &&
    project.activeDeploymentId === null &&
    !!project.cloudflareRelease?.linkedWorker;
  const savedPlacement = savedTarget
    ? {
        deployTarget: savedTarget,
        savedDraft: project.savedDraft,
        activeAwsRoutes: project.activeAwsRoutes,
        awsRelease: savedTarget === "aws" ? (project.awsRelease ?? undefined) : undefined,
        workerActiveId:
          savedTarget === "cloudflare" ? (project.activeDeploymentId ?? undefined) : undefined,
        workerDraft:
          savedTarget === "cloudflare" &&
          (pendingLink || project.savedDraft) &&
          !project.cloudflareRelease?.reviewRequired
            ? (project.cloudflareRelease ?? undefined)
            : undefined,
        workerBaseline:
          savedTarget === "cloudflare" && !project.savedDraft && !pendingLink
            ? (project.cloudflareRelease ?? undefined)
            : undefined,
        workerApproval: undefined,
        workerSecretActions: undefined,
        cloudflareRelease:
          savedTarget === "cloudflare" ? (project.cloudflareRelease ?? undefined) : undefined,
        workspaceId: savedWorkspaceId,
        serverId: hasSavedServer ? (savedServerId ?? undefined) : undefined,
        serverName: hasSavedServer ? (savedServerName ?? undefined) : undefined,
      }
    : {};
  return { savedTarget, savedPlacement };
}

// Config-only visits have no checkout. Project the locked approvals into the
// review UI only for this view. A real scan must supply its own plan, even
// when the selected branch has removed its Wrangler file.
function savedWorkerPlan(
  release: DeploymentConfig["cloudflareRelease"],
): DeploymentConfig["workerPlan"] {
  if (!release?.wranglerEnv && !release?.storage?.length && !release?.events) return;
  return {
    file: "",
    environments: [
      {
        environment: release.wranglerEnv ?? "",
        resources: (release.storage ?? []).map(({ kind, binding, sourceId, sourceName }) => ({
          kind,
          binding,
          id: sourceId,
          name: sourceName,
          action: "reference",
        })),
        events: release.events?.config,
        invalid: [],
        conflicts: [],
        unsupported: [],
      },
    ],
  };
}

interface PreparedConfigArgs {
  provider?: string;
  response: PrepareProjectResponse;
  project: PersistedProject;
  repoName: string;
  owner: string;
  branch: string;
  branches: string[];
  branchPage?: number;
  branchesHasMore?: boolean;
  projectId?: string;
  localPath?: string;
  uploadSessionId?: string;
  /** Source rescans keep settings owned by the operator, not the source tree. */
  preserveDraftSettings?: boolean;
}

interface LoadedProjectState {
  project: PersistedProject;
  envState: ProjectEnvEditState | null;
}

/**
 * Existing-project configuration and env are one hydration boundary. Loading
 * project metadata without its env baseline leaves the deploy wizard unable to
 * distinguish an empty environment from a failed or unattempted read.
 */
async function loadPersistedProjectState(projectId: string): Promise<LoadedProjectState> {
  const projectResponse = await projectsApi.getInfo(projectId);
  const project: PersistedProject =
    projectResponse?.data?.project ?? projectResponse?.project ?? null;
  if (!project) return { project: null, envState: null };

  // Only an explicit empty history can unlock a saved stack. Older responses
  // without deployment metadata and failed or cancelled attempts stay locked.
  const savedDraft = project.id === projectId && project.activeDeploymentId === null &&
    project.latestDeploymentId === null && project.latestDeploymentStatus === null &&
    !project.deletedAt && !project.deletionInProgress && !project.providerUrl;
  const release = project.awsRelease;
  const envResponse = await projectsApi.getEnv(projectId);
  return {
    project: {
      ...project,
      savedDraft,
      savedImagesOnly: release?.kind === "compose" && !hasProjectRepository(project) && !project.localPath,
      ...(savedDraft && release?.kind === "compose" && release.compose && {
        // A previous save or abandoned deploy isn't approval to provision now.
        awsRelease: { ...release, compose: { ...release.compose, confirmed: false } },
      }),
    },
    envState: createProjectEnvEditState(envResponse?.data ?? []),
  };
}

function seedLoadedProjectEnv(
  prev: DeploymentConfig,
  projectId: string | undefined,
  envState: ProjectEnvEditState | null,
  preserveCurrent: boolean,
): DeploymentConfig {
  if (!projectId || !envState) return prev;
  if (preserveCurrent && prev.projectId === projectId && prev.projectEnvBaseline !== null) {
    return prev;
  }
  return {
    ...prev,
    envVars: envState.rows,
    projectEnvBaseline: envState.baseline,
  };
}

interface PreparedProjectContext {
  projectType: DeploymentConfig["projectType"];
  serviceDeploymentMode: DeploymentConfig["serviceDeploymentMode"];
  detectedStack: FrameworkId;
  stackDef: StackDefinition | undefined;
  singleAppCandidate: PrepareProjectResponse["singleAppCandidate"];
  singleStackDef: StackDefinition | undefined;
  composeDefaults: DeploymentConfig["composeDefaults"];
  preparedOptions: DeploymentConfig["options"];
  monorepoApps?: MonorepoAppConfig[];
  monorepoWorkspace?: MonorepoWorkspaceConfig;
}

function buildMonorepoApps(
  response: PrepareProjectResponse,
  domainType: "free" | "custom",
): MonorepoAppConfig[] | undefined {
  if (!response.monorepoApps?.length) return undefined;

  return response.monorepoApps.map((app) =>
    monorepoAppFromScan(app, response.repository.name, domainType),
  );
}

function buildMonorepoWorkspace(
  response: PrepareProjectResponse,
): MonorepoWorkspaceConfig | undefined {
  if (!response.monorepoWorkspace) return undefined;
  return {
    packageManager: response.monorepoWorkspace.packageManager || "npm",
    prepareCommand: response.monorepoWorkspace.prepareCommand || "",
  };
}

interface PreparedRoutingState {
  effectiveHasServer: boolean;
  primaryPort: string;
  hasStoredPort: boolean;
  publicEndpoints: DeploymentConfig["publicEndpoints"];
}

interface PreparedRuntimeConfig {
  runtimeVersion?: string | null;
  runtimeImage?: string | null;
  packageManager: string;
  buildImage: string;
  options: DeploymentConfig["options"];
}

/**
 * The compose pin to scan with: the caller's value, else whatever the saved
 * project already has. The latter is what makes re-entering the wizard on a
 * subpath-compose project detect it the same way it did the first time, instead
 * of falling back to a single-app read of the repo root.
 *
 * Returns a `{ composePath }` fragment to spread into the prepare body — empty
 * when there is nothing to pin, and for `""` (an explicit clear), so a blank
 * value never reaches the API as a pin.
 */
function scanComposePath(
  contextComposePath: string | undefined,
  project: PersistedProject,
): { composePath?: string } {
  const declared =
    contextComposePath ??
    (typeof project?.composePath === "string" ? project.composePath : undefined);
  const trimmed = declared?.trim();
  return trimmed ? { composePath: trimmed } : {};
}

/**
 * The env the scan should interpolate the compose file against (#383). A compose
 * file declaring `${VAR:?...}` is unparseable until VAR has a value, so a re-scan
 * has to carry what the user already entered — otherwise the wizard reports the
 * file as broken even though the deploy itself would resolve the same variable.
 *
 * Returns an `{ env }` fragment to spread into the prepare body, empty when
 * nothing is set so a blank map never reaches the API.
 */
function scanEnv(envVars: EnvironmentVariable[]): { env?: Record<string, string> } {
  const env: Record<string, string> = {};
  for (const { key, value, preserveValue, phase } of envVars) {
    const name = key.trim();
    // A preserved row contains no plaintext to interpolate. Sending its empty
    // display value would repeat the masked-view mistake from #801.
    if (name && !preserveValue && phase !== "runtime") env[name] = value;
  }
  return Object.keys(env).length > 0 ? { env } : {};
}

function hasSavedProjectPort(project: PersistedProject) {
  if (!project) return false;

  if (typeof project.port === "number") return true;

  if (
    typeof project.options?.productionPort === "string" &&
    project.options.productionPort.trim()
  ) {
    return true;
  }

  return Array.isArray(project.publicEndpoints)
    ? project.publicEndpoints.some((endpoint: any) => {
        if (endpoint?.port === undefined || endpoint?.port === null) return false;
        return String(endpoint.port).trim().length > 0;
      })
    : false;
}

// Reading a SAVED project's endpoints into the wizard. Every routing field has to
// survive the trip: the deploy sends this list back, and an omitted redirect CLEARS
// the stored one — so dropping it here would make a redeploy quietly turn a
// redirecting domain back into one that serves the app.
function mapStoredPublicEndpoints(project: PersistedProject) {
  return project?.publicEndpoints?.map(
    (endpoint: {
      port?: number;
      targetPath?: string;
      domain?: string;
      customDomain?: string;
      domainType?: "free" | "custom";
      redirectTo?: string;
      redirectStatus?: number;
    }) =>
      createPublicEndpoint({
        port: endpoint.port ? String(endpoint.port) : "",
        targetPath: endpoint.targetPath || "",
        domain: endpoint.domain || "",
        customDomain: endpoint.customDomain || "",
        domainType: endpoint.domainType || "free",
        redirectTo: endpoint.redirectTo || undefined,
        redirectStatus: endpoint.redirectStatus || undefined,
      }),
  );
}

/**
 * Seed the single-app public-endpoint list: start from whatever the project
 * already saved, then guarantee at least one primary endpoint on the free
 * subdomain — a port for a server app, a "/" path for a static one. Shared by
 * the prepare path (resolvePreparedRoutingState) and the saved-only config-edit
 * path (initializeFromProject) so the two can't drift. `primaryDomain` is passed
 * in because the prepare path also needs it for the monorepo branch.
 */
function buildSingleAppEndpoints(
  project: PersistedProject,
  primaryDomain: string,
  hasServer: boolean,
  port: string,
  domainType: "free" | "custom",
): PublicEndpoint[] {
  return ensurePublicEndpoints(
    mapStoredPublicEndpoints(project),
    hasServer
      ? { port, domain: primaryDomain, domainType }
      : { targetPath: "/", domain: primaryDomain, domainType },
  );
}

function buildPreparedOptions(response: PrepareProjectResponse): DeploymentConfig["options"] {
  // An explicit declared workload (openship.json `workload`, #538) wins over
  // everything and is the ONLY way to reach a worker. Otherwise fall back to the
  // legacy collapse: productionMode "static" is serverless, "host"/"standalone"
  // run a server, and an absent mode derives from the detected start command.
  const declaredWorkload = toWorkloadType(response.workloadType);
  const hasServer = declaredWorkload
    ? declaredWorkload === "web"
    : response.productionMode
      ? response.productionMode !== "static"
      : response.stack === "cloudflare-worker" ||
        response.projectType === "docker" ||
        !!response.startCommand;
  // A worker keeps its explicit type; web/static are equally described by
  // hasServer, so derive (null) rather than pin a redundant value.
  const workloadType: WorkloadType | undefined =
    declaredWorkload && declaredWorkload !== "web" ? declaredWorkload : undefined;
  const hasBuild = !!response.buildCommand || runtimeNeedsInstall(response.stack, response.runtimeVersion, response.installCommand);

  return {
    buildCommand: response.buildCommand ?? "",
    installCommand: response.installCommand ?? "",
    runtimeInstallCommand: response.runtimeInstallCommand ?? "",
    outputDirectory: response.outputDirectory ?? "",
    productionPaths: response.productionPaths.join(", "),
    startCommand: response.startCommand ?? "",
    // A worker runs a process but binds no port — no productionPort.
    productionPort: hasServer ? String(response.port ?? "") : "",
    rootDirectory: response.rootDirectory || "./",
    hasServer,
    hasBuild,
    workloadType,
  };
}

/** Saved limits win over a fresh scan. An unset value uses the server itself as
 * the ceiling; named and custom limits keep the same semantics as project settings. */
function resolveCloudResources(
  resources: (Partial<ResourceValues> & { tier?: ResourceTier }) | null | undefined,
): Pick<DeploymentConfig, "cloudResourceTier" | "cloudResourceCustom"> {
  if (resources?.tier && resources.tier !== "custom") {
    return { cloudResourceTier: resources.tier, cloudResourceCustom: undefined };
  }
  const values = resolveTierResources("custom", resources);
  const tier = resources?.tier === "custom" ? "custom" : detectTier(values);
  return {
    cloudResourceTier: tier,
    cloudResourceCustom: tier === "custom" ? values : undefined,
  };
}

function buildComposeDefaults(
  response: PrepareProjectResponse,
  detectedStack: FrameworkId,
): NonNullable<DeploymentConfig["composeDefaults"]> {
  return {
    framework: detectedStack,
    packageManager: response.packageManager || "npm",
    buildImage: response.buildImage || "node:22",
    options: {
      ...buildPreparedOptions(response),
      productionPort: "",
    },
  };
}

/**
 * Reconstruct a prepare-shaped response from SAVED project + service data.
 *
 * This is the seam that lets the config-edit path (initializeFromProject)
 * hydrate through the exact SAME `buildPreparedConfig` core the repo/local
 * detection paths use — the only difference is the DATA SOURCE (saved DB rows
 * vs a live repo scan). That keeps single-app, services, and monorepo edits on
 * one code path AND means editing never re-clones the repo or collapses a
 * DB-defined compose stack to a single app because the repo has no compose file.
 */
function buildSavedProjectResponse(
  project: NonNullable<PersistedProject>,
  services: Service[],
): PrepareProjectResponse & { services: ComposeServiceInfo[] } {
  // Derive the shape from the ACTUAL saved service rows (monorepo wins, then
  // compose), not the getInfo-provided `projectType` field — a compose project
  // whose rows exist must hydrate as "services" even if that derived field is
  // stale/absent. `serviceKind` treats a null `kind` as compose, matching the
  // rest of the app. Fall back to the field, then "app", only when there are
  // no service rows at all.
  const monorepoRows = services.filter((s) => serviceKind(s) === "monorepo");
  const composeRows = services.filter((s) => serviceKind(s) === "compose");
  const projectType: PrepareProjectResponse["projectType"] = monorepoRows.length
    ? "monorepo"
    : composeRows.length || hasComposeSource(project)
      ? "services"
      : (project.projectType as PrepareProjectResponse["projectType"]) || "app";
  const opts = project.options ?? {};
  const productionPaths: string[] = Array.isArray(opts.productionPaths)
    ? opts.productionPaths
    : typeof opts.productionPaths === "string" && opts.productionPaths.trim()
      ? opts.productionPaths
          .split(",")
          .map((p: string) => p.trim())
          .filter(Boolean)
      : [];

  const composeServices = composeRows.map(normalizeComposeService);

  const monorepoApps: PrepareMonorepoApp[] = monorepoRows.map((s) => ({
    id: s.id,
    enabled: s.enabled,
    exposed: s.exposed,
    environment: s.environment ?? {},
    publicEndpoints: s.publicEndpoints?.length
      ? s.publicEndpoints
      : s.domain || s.customDomain
        ? [
            {
              port: Number(s.exposedPort) || 80,
              domain: s.domain ?? undefined,
              customDomain: s.customDomain ?? undefined,
              domainType: s.domainType ?? undefined,
            },
          ]
        : [],
    name: s.name,
    rootDirectory: s.rootDirectory ?? "",
    stack: (s.framework ?? "unknown") as StackId,
    category: "",
    packageManager: s.packageManager ?? project.packageManager ?? "npm",
    buildCommand: s.buildCommand ?? "",
    installCommand: s.installCommand ?? "",
    runtimeInstallCommand: s.runtimeInstallCommand ?? "",
    startCommand: s.startCommand ?? "",
    buildImage: s.buildImage ?? "",
    outputDirectory: s.outputDirectory ?? "",
    productionPaths: [],
    port: s.exposedPort ? Number(s.exposedPort) || 0 : 0,
  }));

  const branchName = typeof project.gitBranch === "string" ? project.gitBranch : "main";

  return {
    stack: (project.framework as StackId) || "nextjs",
    projectType,
    category: "",
    packageManager: project.packageManager || "npm",
    buildCommand: opts.buildCommand ?? "",
    installCommand: opts.installCommand ?? "",
    runtimeInstallCommand: opts.runtimeInstallCommand ?? "",
    startCommand: opts.startCommand ?? "",
    buildImage: project.buildImage || "node:22",
    runtimeVersion: project.runtimeVersion ?? null,
    runtimeImage: project.runtimeImage ?? null,
    outputDirectory: opts.outputDirectory ?? "",
    rootDirectory: opts.rootDirectory ?? "./",
    productionPaths,
    port: typeof project.port === "number" ? project.port : Number(opts.productionPort) || 0,
    hasServer: opts.hasServer ?? project.hasServer ?? true,
    hasBuild: opts.hasBuild ?? true,
    repository: {
      name: project.gitRepo || project.name || "project",
      full_name:
        project.gitOwner && project.gitRepo
          ? `${project.gitOwner}/${project.gitRepo}`
          : project.name || "project",
      owner: { login: project.gitOwner || "local" },
      private: false,
      default_branch: branchName,
      selected_branch: branchName,
      branches: [{ name: branchName }],
    },
    services: composeServices,
    monorepoApps: monorepoApps.length ? monorepoApps : undefined,
    monorepoWorkspace: project.monorepoWorkspace
      ? {
          packageManager:
            project.monorepoWorkspace.packageManager || project.packageManager || "npm",
          prepareCommand: project.monorepoWorkspace.prepareCommand || "",
        }
      : undefined,
    rootEnv: {},
  };
}

function resolvePreparedProjectContext(
  response: PrepareProjectResponse,
  domainType: "free" | "custom",
): PreparedProjectContext {
  const projectType = response.projectType || "app";
  // Multi-app projects (compose services AND monorepos) default to separate
  // per-app runtimes ("services"), in BOTH cloud and self-hosted - it's the
  // non-lossy shape (every app actually runs). Cloud may later default monorepos
  // to a unified single deployment; branch on platform (usePlatform().selfHosted)
  // here when that runtime lands. Single apps stay "single".
  const serviceDeploymentMode =
    projectType === "services" || projectType === "monorepo" ? "services" : "single";
  const detectedStack = (response.stack || "unknown") as FrameworkId;
  const stackDef = STACKS[detectedStack as keyof typeof STACKS] as StackDefinition | undefined;
  const singleAppCandidate = response.singleAppCandidate;
  const singleStackDef = singleAppCandidate
    ? (STACKS[singleAppCandidate.stack as keyof typeof STACKS] as StackDefinition | undefined)
    : undefined;
  const composeDefaults =
    projectType === "services" ? buildComposeDefaults(response, detectedStack) : undefined;
  const monorepoApps =
    projectType === "monorepo" ? buildMonorepoApps(response, domainType) : undefined;
  const monorepoWorkspace =
    projectType === "monorepo" ? buildMonorepoWorkspace(response) : undefined;

  return {
    projectType,
    serviceDeploymentMode,
    detectedStack,
    stackDef,
    singleAppCandidate,
    singleStackDef,
    composeDefaults,
    preparedOptions: composeDefaults?.options ?? buildPreparedOptions(response),
    monorepoApps,
    monorepoWorkspace,
  };
}

function resolvePreparedRoutingState(
  response: PrepareProjectResponse,
  project: PersistedProject,
  repoName: string,
  context: Pick<PreparedProjectContext, "projectType" | "preparedOptions" | "monorepoApps">,
  domainType: "free" | "custom",
): PreparedRoutingState {
  const effectiveHasServer =
    context.projectType === "services"
      ? context.preparedOptions.hasServer
      : (project?.hasServer ?? context.preparedOptions.hasServer);
  const primaryDomain = project?.slug || normalizeSubdomain(repoName);
  const primaryPort =
    context.projectType === "services"
      ? context.preparedOptions.productionPort
      : String(project?.port ?? response.port ?? "");
  const hasStoredPort = context.projectType === "services" ? false : hasSavedProjectPort(project);

  // Monorepo domains belong to their service, never a second project-level array.
  if (context.projectType === "monorepo") {
    return { effectiveHasServer, primaryPort, hasStoredPort, publicEndpoints: [] };
  }

  // Declared domains (openship.json) seed the single-app endpoints, unless the
  // project was already saved with its own (a config edit shouldn't be clobbered).
  if (response.publicEndpoints?.length && !mapStoredPublicEndpoints(project)?.length) {
    return {
      effectiveHasServer,
      primaryPort,
      hasStoredPort,
      publicEndpoints: response.publicEndpoints.map((e) =>
        createPublicEndpoint({
          domain: e.domain ?? "",
          customDomain: e.customDomain ?? "",
          domainType: e.domainType ?? (e.customDomain ? "custom" : "free"),
          port: e.port != null ? String(e.port) : effectiveHasServer ? primaryPort : "",
          targetPath: e.targetPath ?? (effectiveHasServer ? "" : "/"),
        }),
      ),
    };
  }

  return {
    effectiveHasServer,
    primaryPort,
    hasStoredPort,
    publicEndpoints: buildSingleAppEndpoints(
      project,
      primaryDomain,
      effectiveHasServer,
      primaryPort,
      domainType,
    ),
  };
}

function resolvePreparedRuntimeConfig(
  response: PrepareProjectResponse,
  project: PersistedProject,
  context: Pick<PreparedProjectContext, "composeDefaults" | "preparedOptions">,
  routing: Pick<PreparedRoutingState, "effectiveHasServer" | "primaryPort">,
): PreparedRuntimeConfig {
  if (context.composeDefaults) {
    return {
      packageManager: context.composeDefaults.packageManager,
      buildImage: context.composeDefaults.buildImage,
      options: {
        ...context.composeDefaults.options,
        productionPort: routing.primaryPort,
      },
    };
  }

  return {
    packageManager: project?.packageManager || response.packageManager || "npm",
    buildImage: project?.buildImage || response.buildImage || "node:22",
    runtimeVersion: project ? project.runtimeVersion ?? null : response.runtimeVersion ?? null,
    runtimeImage: project ? project.runtimeImage ?? null : response.runtimeImage ?? null,
    options: {
      buildCommand: project?.buildCommand ?? response.buildCommand ?? "",
      installCommand: project?.installCommand ?? response.installCommand ?? "",
      runtimeInstallCommand: project?.runtimeInstallCommand ?? response.runtimeInstallCommand ?? "",
      outputDirectory: project?.outputDirectory ?? response.outputDirectory ?? "",
      productionPaths: project?.productionPaths ?? response.productionPaths.join(", "),
      startCommand: project?.startCommand ?? response.startCommand ?? "",
      productionPort: routing.primaryPort,
      rootDirectory: project?.rootDirectory || response.rootDirectory || "./",
      hasServer: routing.effectiveHasServer,
      hasBuild: project?.hasBuild ?? context.preparedOptions.hasBuild,
    },
  };
}

function resolvePreparedSingleModeDefaults(
  context: Pick<PreparedProjectContext, "singleAppCandidate" | "singleStackDef">,
  normalizeBuildStrategy: (
    projectType: DeploymentConfig["projectType"],
    stackDef: StackDefinition | undefined,
  ) => BuildStrategy,
  normalizeRuntimeMode: (
    projectType: DeploymentConfig["projectType"],
  ) => DeploymentConfig["runtimeMode"],
): Pick<DeploymentModeSnapshot, "buildStrategy" | "runtimeMode"> | undefined {
  if (!context.singleAppCandidate) {
    return undefined;
  }

  return {
    buildStrategy: normalizeBuildStrategy(
      context.singleAppCandidate.projectType,
      context.singleStackDef,
    ),
    runtimeMode: normalizeRuntimeMode(context.singleAppCandidate.projectType),
  };
}

/**
 * Owns the deployment configuration state and prepare logic.
 *
 * Prepare = resolve project info from a source (GitHub repo or local path),
 * detect stack, and populate config with defaults.
 *
 * The user's global build mode preference (from settings) is fetched once
 * and used as the initial default for buildStrategy - but the per-deploy
 * value in config is the sole source of truth sent to the API.
 */
export function useDeploymentConfig() {
  const [config, setConfig] = useState<DeploymentConfig>(DEFAULT_CONFIG);
  const [isRescanning, setIsRescanning] = useState(false);
  const rescanInProgress = useRef(false);
  const userBuildPref = useRef<BuildMode>("auto");
  // Free subdomains need Cloud, so a Cloud-less self-hosted instance seeds new
  // endpoints as custom instead of offering a `.opsh.io` name preflight rejects.
  const newEndpointDomainType = useDefaultDomainType();

  const normalizeConfig = useCallback((next: DeploymentConfig): DeploymentConfig => {
    // A source rescan or framework edit can turn a static site into a Node
    // app. Keep the selected account and routes, but drop incompatible options.
    // Existing projects have an immutable destination and runtime kind.
    if (!next.projectId && (next.cloudflareRelease || next.awsRelease)) {
      const kind = next.projectType === "app" ? managedHostingKind(next.framework, workloadOf(next.options)) : undefined;
      if (
        kind &&
        next.cloudflareRelease &&
        (kind !== next.cloudflareRelease.kind ||
          (next.framework === "cloudflare-worker"
            ? next.cloudflareRelease.entrypoint
            : next.cloudflareRelease.linkedWorker ||
              next.cloudflareRelease.wranglerEnv ||
              next.cloudflareRelease.storage ||
              next.cloudflareRelease.events))
      ) {
        next = {
          ...next,
          cloudflareRelease: { credentialId: next.cloudflareRelease.credentialId, kind },
        };
      }
      if (next.awsRelease && usesServiceDeployment(next) && next.awsRelease.kind !== "compose") {
        const { credentialId, region, buildSize } = next.awsRelease;
        next = { ...next, awsRelease: { kind: "compose", credentialId, region, buildSize, compose: awsComposeDefaults(next.services) } };
      } else if (kind && next.awsRelease && kind !== next.awsRelease.kind) {
        const { credentialId, region, buildCache, buildSize } = next.awsRelease;
        const awsRelease = { credentialId, region, kind, buildCache, buildSize };
        if (!supportsAwsBuildMachine(awsRelease)) awsRelease.buildSize = undefined;
        next = { ...next, awsRelease };
      }
    }
    return syncActiveModeSnapshot(syncPublicEndpointState(next));
  }, []);

  const normalizePreparedConfig = useCallback(
    (
      next: DeploymentConfig,
      singleModeDefaults?: Pick<DeploymentModeSnapshot, "buildStrategy" | "runtimeMode">,
    ): DeploymentConfig => {
      const normalized = normalizeConfig(next);

      // Auto-snapshot the single-mode shape for any multi-app project
      // (compose services OR monorepo sub-apps). When the operator
      // later flips the deployment-mode toggle, the snapshot is
      // restored without rebuilding from scratch.
      if (normalized.projectType !== "services" && normalized.projectType !== "monorepo") {
        return normalized;
      }

      const singleSnapshot = buildSingleModeSnapshot(normalized, singleModeDefaults);
      if (!singleSnapshot) {
        return normalized;
      }

      return {
        ...normalized,
        modeSnapshots: {
          ...normalized.modeSnapshots,
          single: singleSnapshot,
        },
      };
    },
    [normalizeConfig],
  );

  // Fetch user's global build mode preference once
  useEffect(() => {
    settingsApi
      .get()
      .then((res) => {
        if (res?.buildMode) userBuildPref.current = res.buildMode;
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/context/deployment/useDeploymentConfig");
        /* non-critical - fall back to stack default */
      });
  }, []);

  /**
   * Name the target machine from its ID, whenever nothing else has.
   *
   * `serverId` is the truth and the name is derived from it — but the derivation lived in three
   * places that each only cover their own entry path: the target step publishes it after picking,
   * a saved project carries `project.serverName`, and the build-status payload resolves it for a
   * loaded deploy. A deploy that reaches the progress screen by any OTHER route — redeploy, a
   * migration's deploy, a wizard step whose server list hadn't resolved before the deploy
   * started — arrived with an id and no name, and the panel showed the bare word "Server". Which
   * is exactly the fact an operator most wants on a screen that is about to change a machine.
   *
   * Here rather than a fourth call site: this is the one place that sees every config, whatever
   * produced it. It only ever FILLS a gap — never overwrites a name someone already resolved —
   * so it cannot fight the other three.
   */
  useEffect(() => {
    if (config.deployTarget !== "server" || !config.serverId || config.serverName) return;
    let live = true;
    void systemApi
      .listServers()
      .then((list) => {
        if (!live) return;
        const match = list.find((srv) => srv.id === config.serverId);
        const name = match?.name || match?.sshHost;
        // A server we can't find is not evidence of "no name" — leave the fallback wording
        // rather than writing an empty string that would look resolved.
        if (name) setConfig((prev) => (prev.serverName ? prev : { ...prev, serverName: name }));
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/context/deployment/useDeploymentConfig");
      });
    return () => {
      live = false;
    };
  }, [config.deployTarget, config.serverId, config.serverName]);

  const updateConfig = useCallback(
    (updates: Partial<DeploymentConfig> | ((current: DeploymentConfig) => Partial<DeploymentConfig>)) => {
      setConfig((prev) => {
        const next = { ...prev, ...(typeof updates === "function" ? updates(prev) : updates) };
        // A previous review never authorizes another AWS account, region or machine.
        const release = next.awsRelease;
        if (release?.compose?.confirmed &&
            (release.credentialId !== prev.awsRelease?.credentialId || release.region !== prev.awsRelease?.region ||
              release.buildSize !== prev.awsRelease?.buildSize || release.compose.services !== prev.awsRelease?.compose?.services)) {
          next.awsRelease = { ...release, compose: { ...release.compose, confirmed: false } };
        }
        return normalizeConfig(invalidateWorkerLink(prev, next));
      });
    },
    [normalizeConfig],
  );

  const updateOptions = useCallback(
    (updates: Partial<DeploymentConfig["options"]>) => {
      setConfig((prev) => {
        const next = { ...prev, options: { ...prev.options, ...updates } };
        return normalizeConfig(invalidateWorkerLink(prev, next));
      });
    },
    [normalizeConfig],
  );

  /** Resolve the seed buildStrategy. An explicit global pref (Settings) wins;
   *  otherwise default to "server" — UNIFIED BUILD, i.e. build where you deploy.
   *  The wizard's target-aware preselect then confirms this per target (a bare
   *  local target builds locally, a server/cloud target builds remotely with a
   *  clone-on-server via git-credential forwarding). Matches the API default
   *  (settings.service resolves the same "server" fallback). docker/services are
   *  coerced to "server" in normalizeBuildStrategy; cloud is forced downstream. */
  const resolveInitialStrategy = useCallback(
    (stackDef: StackDefinition | undefined): BuildStrategy => {
      const pref = userBuildPref.current;
      if (pref === "server" || pref === "local") return pref;
      return stackDef?.defaultBuildStrategy ?? "server";
    },
    [],
  );

  const normalizeBuildStrategy = useCallback(
    (
      projectType: DeploymentConfig["projectType"],
      stackDef: StackDefinition | undefined,
    ): BuildStrategy => {
      if (projectType === "docker" || projectType === "services") {
        return "server";
      }
      return resolveInitialStrategy(stackDef);
    },
    [resolveInitialStrategy],
  );

  const normalizeRuntimeMode = useCallback(
    (projectType: DeploymentConfig["projectType"]): DeploymentConfig["runtimeMode"] => {
      if (projectType === "docker" || projectType === "services") {
        return "docker";
      }
      return DEFAULT_CONFIG.runtimeMode;
    },
    [],
  );

  const buildPreparedConfig = useCallback(
    (prev: DeploymentConfig, args: PreparedConfigArgs): DeploymentConfig => {
      const {
        response,
        project,
        repoName,
        owner,
        branch,
        branches,
        branchPage,
        branchesHasMore,
        projectId,
        localPath,
        uploadSessionId,
      } = args;
      const preparedContext = resolvePreparedProjectContext(response, newEndpointDomainType);
      const routingState = resolvePreparedRoutingState(
        response,
        project,
        repoName,
        preparedContext,
        newEndpointDomainType,
      );
      const runtimeConfig = resolvePreparedRuntimeConfig(
        response,
        project,
        preparedContext,
        routingState,
      );
      // The wizard can stay mounted across imports. Two missing IDs alone
      // cannot establish that a new scan belongs to the current draft.
      const gitProvider = args.provider ?? project?.gitProvider;
      const sameSource = projectId
        ? prev.projectId === projectId
        : !prev.projectId && draftSourceKey(prev) === draftSourceKey({
            gitProvider, owner, repo: repoName, localPath, uploadSessionId, options: runtimeConfig.options,
          });
      const sameDraft = sameSource && args.preserveDraftSettings;
      const sourceEnv = mergePreparedSourceEnv(
        // Saved projects already have their own rows from seedLoadedProjectEnv.
        projectId || sameSource ? prev.envVars : [],
        response.rootEnv,
        response.openshipEnvKeys,
      );

      const services = (response.services ?? []).map(service => ({
        ...service,
        publicEndpoints: service.publicEndpoints?.map(createPublicEndpoint),
      }));
      // An existing project's picker is locked. Load its actual destination
      // on direct Git visits too. Branch rescans have no project payload and
      // retain the current placement, never the previous project's credentials.
      const placement = project?.deployTarget === "cloudflare" || project?.deployTarget === "aws"
        ? projectPlacement(project).savedPlacement
        : !sameSource && (prev.deployTarget === "cloudflare" || prev.deployTarget === "aws")
          ? { deployTarget: DEFAULT_CONFIG.deployTarget, cloudflareRelease: undefined, awsRelease: undefined }
          : {};
      // A branch can introduce Wrangler on a project whose destination is
      // locked. Keep the detection visible but require a compatible framework.
      const framework = projectId && project?.framework ? project.framework
        : projectId && sameDraft && prev.framework === "cloudflare-worker" && prev.cloudflareRelease
          ? prev.framework : preparedContext.detectedStack;
      const workerMismatch = projectId && framework === "cloudflare-worker" &&
        !(project ? project.cloudflareRelease : sameSource && prev.cloudflareRelease);
      const savedDraft = project?.savedDraft ?? (sameDraft && prev.savedDraft);
      const savedImagesOnly = project?.savedImagesOnly ?? (sameDraft && prev.savedImagesOnly);
      return normalizePreparedConfig(
        {
          ...prev,
          projectId,
          savedDraft,
          savedImagesOnly,
          activeAwsRoutes:
            project?.activeAwsRoutes ?? (sameDraft ? prev.activeAwsRoutes : undefined),
          // The layout can outlive the wizard. DNS grants belong only to the
          // session that selected the hostname and approved any replacement.
          ...(!sameDraft && {
            hostingRoutes: undefined,
            composeDomainDrafts: undefined,
            hostingHostname: undefined,
            hostingDnsCredentialId: undefined,
            hostingDnsReplacement: undefined,
            routingDnsConnections: undefined,
          }),
          workerActiveId: sameDraft ? prev.workerActiveId : undefined,
          workerDraft: sameDraft ? prev.workerDraft : undefined,
          workerBaseline: sameDraft ? prev.workerBaseline : undefined,
          workerApproval: undefined,
          workerSecretActions: undefined,
          ...placement,
          ...(project?.awsRelease?.kind === "compose" && {
            deployTarget: "aws",
            awsRelease:
              sameDraft &&
              savedDraft &&
              prev.savedDraft &&
              prev.awsRelease?.credentialId === project.awsRelease.credentialId &&
              prev.awsRelease?.region === project.awsRelease.region
                ? prev.awsRelease
                : project.awsRelease,
            cloudflareRelease: undefined,
            serverId: undefined,
            serverName: undefined,
            workspaceId: undefined,
          }),
          repo: repoName,
          owner,
          gitProvider,
          localPath,
          uploadSessionId,
          projectName: project?.name || repoName,
          // The scan echoes back the compose path it actually used (request value or
          // the one openship.json declared), so the field shows what's in effect and
          // the value survives into the project row on save.
          composePath: response.composePath ?? (project?.composePath as string | undefined),
          projectType: preparedContext.projectType,
          serviceDeploymentMode: preparedContext.serviceDeploymentMode,
          composeDefaults: preparedContext.composeDefaults,
          singleAppCandidate: preparedContext.singleAppCandidate,
          monorepoApps:
            sameDraft &&
            prev.projectType === "monorepo" &&
            preparedContext.projectType === "monorepo"
              ? reconcileMonorepoApps(prev.monorepoApps ?? [], preparedContext.monorepoApps ?? [])
              : preparedContext.monorepoApps,
          monorepoWorkspace:
            sameDraft &&
            prev.projectType === "monorepo" &&
            preparedContext.projectType === "monorepo"
              ? (prev.monorepoWorkspace ?? preparedContext.monorepoWorkspace)
              : preparedContext.monorepoWorkspace,
          // Same hydration rule as readiness/framework below: an EXISTING project keeps its
          // SAVED rules, so re-opening "Edit build config" and saving cannot silently replace
          // an operator's redirects/headers with whatever the repo's vercel.json happens to
          // say. A brand-new deploy honours the fresh scan, which is the seeding case.
          cloudStaticHosting: project?.cloudStaticHosting ?? "pages",
          routingConfig: projectId
            ? (project?.routingConfig ?? response.routing ?? undefined)
            : (response.routing ?? undefined),
          // Readiness gate. Same hydration rule as framework/runtimeMode: an
          // EXISTING project keeps its SAVED value so a config-save can't silently
          // clear a gate the operator turned on; a brand-new deploy honours what
          // openship.json declared. Neither present ⇒ undefined ⇒ off.
          readiness: projectId
            ? (project?.readiness ?? undefined)
            : (response.readiness ?? undefined),
          githubChecks: sameDraft ? prev.githubChecks : (project?.githubChecks ?? undefined),
          // A saved empty list is an explicit opt-out; a rescan must not enable
          // database-changing commands that the operator already disabled.
          releaseCommands: projectId
            ? (project?.releaseCommands ?? undefined)
            : (response.releaseCommands ?? undefined),
          // Same rule as releaseCommands: a saved [] is an explicit opt-out.
          roles: projectId ? (project?.roles ?? undefined) : (response.roles ?? undefined),
          // Deliberately NOT projectId-gated like readiness/framework: this is what
          // the scan just observed in the repo, not a value the operator owns, so a
          // config edit on an existing project must show the file's CURRENT state.
          configDiagnostics: response.configDiagnostics ?? undefined,
          // Same rule: the Compose file's current state, so a rescan that no longer
          // reports a key clears the notice.
          unsupportedCompose: response.unsupportedCompose ?? undefined,
          workerPlan: response.workerPlan,
          workerPreviewKey: undefined,
          ...(!projectId &&
            sameSource &&
            (prev.cloudflareRelease?.storage ||
              prev.cloudflareRelease?.events ||
              prev.cloudflareRelease?.linkedWorker) && {
              cloudflareRelease: {
                ...prev.cloudflareRelease,
                storage: undefined,
                events: undefined,
                linkedWorker: undefined,
              },
            }),
          modeSnapshots: undefined,
          // For an EXISTING project (projectId set — config edit or redeploy)
          // prefer the SAVED framework so a fresh re-detection can't silently
          // rewrite it on save. Fall back to detection for a brand-new deploy
          // (or if the saved value is somehow missing). detectedFramework stays
          // the fresh detection for informational/UI purposes.
          framework: workerMismatch ? "unknown" : framework,
          detectedFramework:
            preparedContext.detectedStack === "unknown" ? null : preparedContext.detectedStack,
          buildStrategy: normalizeBuildStrategy(
            preparedContext.projectType,
            preparedContext.stackDef,
          ),
          // Same hydration rule as framework: for an EXISTING project keep the
          // SAVED runtime isolation so a config-save can't silently rewrite a
          // chosen "docker" back to the "bare" default. resolvePreparedRuntimeConfig
          // hydrates every OTHER options field from the project but not this one,
          // so without this the wizard would re-send the default and clobber it.
          //
          // When the column is UNSET (legacy projects — 0021 added runtime_mode
          // nullable with no backfill), default an existing project to "docker":
          // the historical default runtime was the sandbox, so an un-chosen project
          // must NOT be silently downgraded to Direct-on-host (bare) on save. Only
          // brand-new deploys (no projectId) use the projectType-derived default.
          runtimeMode:
            projectId && (project?.runtimeMode === "bare" || project?.runtimeMode === "docker")
              ? project.runtimeMode
              : projectId
                ? "docker"
                : // Brand-new deploy: honor a declared runtime (openship.json) for a
                  // single app; services/docker stay pinned to "docker" by normalize.
                  response.runtimeMode &&
                    preparedContext.projectType !== "services" &&
                    preparedContext.projectType !== "docker"
                  ? response.runtimeMode
                  : normalizeRuntimeMode(preparedContext.projectType),
          runtimeModeExplicit: !!projectId || !!response.runtimeMode,
          packageManager: runtimeConfig.packageManager,
          buildImage: runtimeConfig.buildImage,
          runtimeVersion: project
            ? (project.runtimeVersion ?? null)
            : (response.runtimeVersion ?? null),
          runtimeImage: project ? (project.runtimeImage ?? null) : (response.runtimeImage ?? null),
          branch,
          branches,
          branchPage: branchPage ?? 0,
          branchesHasMore: branchesHasMore ?? false,
          services,
          ...(!projectId &&
            sameSource &&
            prev.awsRelease?.kind === "compose" &&
            usesServiceDeployment(preparedContext) && {
              awsRelease: { ...prev.awsRelease, compose: awsComposeDefaults(services) },
            }),
          composeRevision: response.composeRevision,
          composeChanges: response.composeChanges,
          publicEndpoints: routingState.publicEndpoints,
          // openship.json is an explicit deploy contract, so its env is already
          // active. A generic adjacent `.env` remains opt-in through Import .env.
          envVars: sourceEnv.envVars,
          projectEnvBaseline: projectId ? prev.projectEnvBaseline : null,
          rootEnvVars: sourceEnv.rootEnvVars,
          productionPortTouched: routingState.hasStoredPort,
          lastAutoDetectedEnvPort: null,
          options: runtimeConfig.options,
          // Editing an existing project preserves its saved limits. Only a new
          // project inherits resources declared by its source.
          ...resolveCloudResources(
            projectId ? (project?.resources?.production ?? project?.resources) : response.resources,
          ),
        },
        resolvePreparedSingleModeDefaults(
          preparedContext,
          normalizeBuildStrategy,
          normalizeRuntimeMode,
        ),
      );
    },
    [normalizeBuildStrategy, normalizePreparedConfig, normalizeRuntimeMode],
  );

  // ── Prepare from GitHub repo ───────────────────────────────────────────────

  const initializeFromRepo = useCallback(
    async (
      owner: string,
      repo: string,
      force?: string,
      context?: {
        provider?: string;
        branch?: string;
        serverId?: string;
        projectId?: string;
        composePath?: string;
        env?: Record<string, string>;
        preserveEnvState?: boolean;
      },
    ): Promise<{
      success: boolean;
      error?: string;
      errorType?: string;
      errorCode?: string;
      buildInProgress?: boolean;
    }> => {
      // The source this scan attempted, for the failure paths below. A failed
      // scan must not leave the wizard source-less: the branch selector and
      // compose-path rescan both read owner/repo/branch from config, so the
      // attempted source is recorded even when prepare fails (#1666). Never
      // clobber an identity the operator has since moved to — a scan that
      // resolves after navigation to another project must not rewrite it.
      let attemptedSource: { provider: string; owner: string; repo: string; branch?: string } | null = null;
      const seedAttemptedSource = () => {
        if (!attemptedSource) return;
        const source = attemptedSource;
        setConfig((prev) => {
          if (
            (prev.gitProvider && prev.gitProvider !== source.provider) ||
            (prev.owner && prev.owner !== source.owner) ||
            (prev.repo && prev.repo !== source.repo)
          )
            return prev;
          if (
            prev.owner === source.owner &&
            prev.repo === source.repo &&
            prev.branch === (source.branch ?? prev.branch)
          )
            return prev;
          return {
            ...prev,
            gitProvider: source.provider,
            owner: source.owner,
            repo: source.repo,
            branch: source.branch ?? prev.branch,
          };
        });
      };

      try {
        let project: PersistedProject = null;
        let projectEnvState: ProjectEnvEditState | null = null;

        if (context?.projectId) {
          const loaded = await loadPersistedProjectState(context.projectId);
          project = loaded.project;
          projectEnvState = loaded.envState;

          if (!project) {
            return {
              success: false,
              error: "Project environment was not found",
              errorType: "api_error",
            };
          }
        }

        const sourceProvider = project?.gitProvider ?? context?.provider ?? DEFAULT_GIT_PROVIDER;
        const sourceOwner = project?.gitOwner || owner;
        const sourceRepo = project?.gitRepo || repo;
        const projectBranch = typeof project?.gitBranch === "string" ? project.gitBranch : "";
        const requestedBranch = context?.branch?.trim() || projectBranch.trim() || undefined;
        const changesSavedBranch = !!project && requestedBranch !== projectBranch;
        attemptedSource = { provider: sourceProvider, owner: sourceOwner, repo: sourceRepo, branch: requestedBranch };

        const preparedSource: PrepareProjectSource = {
          source: "git",
          provider: sourceProvider,
          owner: sourceOwner,
          repo: sourceRepo,
          branch: requestedBranch,
          serverId: context?.serverId ?? project?.serverId ?? config.serverId,
          force,
          ...(project?.framework === "cloudflare-worker" &&
            project.rootDirectory && { rootDirectory: project.rootDirectory }),
          ...scanComposePath(context?.composePath, changesSavedBranch ? null : project),
          ...(context?.env ? { env: { ...context.env } } : {}),
        };
        const response = await deployApi.prepare({ ...preparedSource, projectId: context?.projectId, includeEnv: true });

        if (response?.error) {
          seedAttemptedSource();
          return { success: false, error: response.error, errorType: "api_error" };
        }

        if (response?.current_status === "running" || response?.exists) {
          return { success: false, buildInProgress: true };
        }

        if (project && context?.projectId) {
          const saved = buildSavedProjectResponse(
            project,
            (await servicesApi.list(context.projectId)).services ?? [],
          );
          if (saved.projectType === "monorepo") {
            const roots = new Set(
              saved.monorepoApps?.map((app) => normalizeAppRoot(app.rootDirectory)),
            );
            response.monorepoApps = [
              ...(saved.monorepoApps ?? []),
              ...(response.monorepoApps ?? []).filter(
                (app) => !roots.has(normalizeAppRoot(app.rootDirectory)),
              ),
            ];
            response.projectType = "monorepo";
            response.monorepoWorkspace = saved.monorepoWorkspace ?? response.monorepoWorkspace;
          }
        }

        const repoName = response.repository.name || sourceRepo;
        const selectedBranch =
          requestedBranch ||
          response.repository.selected_branch ||
          response.repository.default_branch ||
          "";
        const branches = response.repository.branches?.map((b: any) => b.name) || [];
        const branchOptions =
          selectedBranch && !branches.includes(selectedBranch)
            ? [selectedBranch, ...branches]
            : branches;
        setConfig((prev) =>
          buildPreparedConfig(
            seedLoadedProjectEnv(
              prev,
              context?.projectId,
              projectEnvState,
              context?.preserveEnvState === true,
            ),
            {
              response,
              // Saved build defaults and compose pins describe the saved ref.
              // Keep project-owned settings when an explicit ref overrides it.
              project: changesSavedBranch
                ? {
                    name: project?.name,
                    savedDraft: project?.savedDraft,
                    activeDeploymentId: project?.activeDeploymentId,
                    activeAwsRoutes: project?.activeAwsRoutes,
                    savedImagesOnly: project?.savedImagesOnly,
                    awsRelease: project?.awsRelease,
                    deployTarget: project?.deployTarget,
                    cloudflareRelease: project?.cloudflareRelease,
                    framework:
                      project?.framework === "cloudflare-worker" ? project.framework : undefined,
                    runtimeMode: project?.runtimeMode,
                    readiness: project?.readiness,
                    githubChecks: project?.githubChecks,
                    releaseCommands: project?.releaseCommands,
                    roles: project?.roles,
                    routingConfig: project?.routingConfig,
                  }
                : project,
              repoName,
              owner: response.repository.owner?.login || sourceOwner,
              provider: sourceProvider,
              branch: selectedBranch,
              branches: branchOptions,
              branchPage: 1,
              branchesHasMore: Boolean(response.repository.branches_has_more),
              projectId: context?.projectId,
              preserveDraftSettings: context?.preserveEnvState,
            },
          ),
        );

        return { success: true };
      } catch (err) {
        const errorMessage = getApiErrorMessage(err, "Failed to fetch repository data");
        seedAttemptedSource();
        return {
          success: false,
          error: errorMessage,
          errorType: err instanceof ApiError ? "api_error" : "network_error",
          errorCode: getApiErrorCode(err) ?? undefined,
        };
      }
    },
    [buildPreparedConfig, config.serverId],
  );

  // A branch is a different source tree. Commit its name and detection together,
  // leaving the last valid config intact if the scan fails. Do not carry a
  // compose pin or saved build defaults from the previous branch into this scan.
  const rescanWithBranch = useCallback(
    async (branch: string): Promise<{ success: boolean; error?: string }> => {
      const requestedBranch = branch.trim();
      if (rescanInProgress.current) return { success: false };
      if (!requestedBranch || requestedBranch === config.branch) return { success: true };
      if (
        !config.owner ||
        !config.repo ||
        config.localPath ||
        config.uploadSessionId ||
        config.isApp
      ) {
        return { success: false, error: "This project has no git source to re-scan" };
      }

      rescanInProgress.current = true;
      setIsRescanning(true);
      try {
        const response = await deployApi.prepare({
          projectId: config.projectId,
          provider: config.gitProvider,
          owner: config.owner,
          repo: config.repo,
          serverId: config.serverId,
          branch: requestedBranch,
          ...scanEnv(config.envVars),
          includeEnv: true,
        });
        if (response.error) return { success: false, error: response.error };

        setConfig((prev) => {
          // The provider can survive navigation to another project's build page.
          if (
            prev.projectId !== config.projectId ||
            prev.gitProvider !== config.gitProvider ||
            prev.owner !== config.owner ||
            prev.repo !== config.repo ||
            prev.branch !== config.branch ||
            prev.serverId !== config.serverId
          )
            return prev;

          const prepared = buildPreparedConfig(prev, {
            response,
            project: null,
            repoName: config.repo,
            provider: config.gitProvider,
          owner: config.owner,
            branch: requestedBranch,
            branches: Array.from(
              new Set([
                requestedBranch,
                ...config.branches,
                ...(response.repository.branches?.map((entry) => entry.name) ?? []),
              ]),
            ),
            branchPage: 1,
            branchesHasMore: Boolean(response.repository.branches_has_more),
            projectId: config.projectId,
            preserveDraftSettings: true,
          });
          const requiresDocker =
            prepared.projectType === "services" || prepared.projectType === "docker";
          // Source defaults are fresh; operator-owned project settings and env
          // edits remain staged. In particular, never rehydrate masked env here.
          return normalizePreparedConfig(
            invalidateWorkerLink(prev, {
              ...prepared,
              projectName: prev.projectName,
              // Keep single-app domains and redirects; normalization updates the
              // primary endpoint to the freshly detected port or static path.
              publicEndpoints:
                (prev.projectType === "app" || prev.projectType === "docker") &&
                (prepared.projectType === "app" || prepared.projectType === "docker")
                  ? prev.publicEndpoints
                  : prepared.publicEndpoints,
              runtimeMode: requiresDocker ? "docker" : prev.runtimeMode,
              buildStrategy: requiresDocker ? "server" : prev.buildStrategy,
              readiness: prev.readiness,
              releaseCommands:
                prev.releaseCommands !== undefined || prev.projectId
                  ? prev.releaseCommands
                  : prepared.releaseCommands,
              roles: prev.roles !== undefined || prev.projectId ? prev.roles : prepared.roles,
              routingConfig: prev.routingConfig,
              cloudResourceTier: prev.cloudResourceTier,
              cloudResourceCustom: prev.cloudResourceCustom,
            }),
          );
        });
        return { success: true };
      } catch (err) {
        return {
          success: false,
          error: getApiErrorMessage(err, "Failed to scan the selected branch"),
        };
      } finally {
        rescanInProgress.current = false;
        setIsRescanning(false);
      }
    },
    [config, buildPreparedConfig, normalizePreparedConfig],
  );

  // ── Prepare from local path ────────────────────────────────────────────────

  const initializeFromLocal = useCallback(
    async (
      path: string,
      context?: {
        projectId?: string;
        composePath?: string;
        env?: Record<string, string>;
        preserveEnvState?: boolean;
      },
    ): Promise<{ success: boolean; error?: string; errorType?: string }> => {
      try {
        let project: PersistedProject = null;
        let projectEnvState: ProjectEnvEditState | null = null;

        if (context?.projectId) {
          const loaded = await loadPersistedProjectState(context.projectId);
          project = loaded.project;
          projectEnvState = loaded.envState;
          if (!project) {
            return { success: false, error: "Project was not found", errorType: "api_error" };
          }
        }

        const preparedSource: PrepareProjectSource = {
          source: "local",
          path,
          ...scanComposePath(context?.composePath, project),
          ...(context?.env ? { env: { ...context.env } } : {}),
        };
        const response = await deployApi.prepare({ ...preparedSource, projectId: context?.projectId, includeEnv: true });

        if (response?.error) {
          return { success: false, error: response.error, errorType: "api_error" };
        }

        const name = response.repository.name || path.split("/").pop() || "project";
        setConfig((prev) =>
          buildPreparedConfig(
            seedLoadedProjectEnv(
              prev,
              context?.projectId,
              projectEnvState,
              context?.preserveEnvState === true,
            ),
            {
              response,
              project,
              repoName: name,
              owner: "local",
              branch: project?.gitBranch || response.repository.default_branch || "main",
              branches: [],
              projectId: context?.projectId,
              localPath: path,
              preserveDraftSettings: context?.preserveEnvState,
            },
          ),
        );

        return { success: true };
      } catch (err) {
        const errorMessage = getApiErrorMessage(err, "Failed to scan local project");
        return {
          success: false,
          error: errorMessage,
          errorType: err instanceof ApiError ? "api_error" : "network_error",
        };
      }
    },
    [buildPreparedConfig],
  );

  // ── Re-scan pinned to an explicit compose path ─────────────────────────────
  // The one config field that cannot be applied locally: projectType, the service
  // list, and each service's env all come from the compose file, so pointing at a
  // different file means re-reading the source. Routes back through the same
  // initialize* path the wizard entered by, so the resulting config is identical
  // to a fresh scan of that path — no partially-updated middle state.
  const rescanWithComposePath = useCallback(
    async (
      composePath: string,
    ): Promise<{ success: boolean; error?: string; errorType?: string }> => {
      if (rescanInProgress.current) return { success: false };
      rescanInProgress.current = true;
      setIsRescanning(true);
      try {
        // "" clears the pin: the initialize* paths drop a blank value, so the scan
        // falls back to ordinary root detection.
        const trimmed = composePath.trim();
        // Carry the env the user has already entered so a compose file with
        // required variables re-scans instead of erroring as unparseable (#383).
        const env = scanEnv(config.envVars);

        if (config.localPath) {
          return await initializeFromLocal(config.localPath, {
            projectId: config.projectId,
            composePath: trimmed,
            preserveEnvState: true,
            ...env,
          });
        }
        if (!config.owner || !config.repo) {
          return {
            success: false,
            error: "This project has no git or local source to re-scan",
            errorType: "api_error",
          };
        }
        const result = await initializeFromRepo(config.owner, config.repo, undefined, {
          provider: config.gitProvider,
          branch: config.branch,
          serverId: config.serverId,
          projectId: config.projectId,
          composePath: trimmed,
          preserveEnvState: true,
          ...env,
        });
        return { success: result.success, error: result.error, errorType: result.errorType };
      } finally {
        rescanInProgress.current = false;
        setIsRescanning(false);
      }
    },
    [
      config.localPath,
      config.gitProvider,
      config.owner,
      config.repo,
      config.branch,
      config.projectId,
      config.serverId,
      config.envVars,
      initializeFromLocal,
      initializeFromRepo,
    ],
  );

  // ── Folder upload: seed from the uploaded source's scan ─────────────────────
  // The folder was already uploaded (to an Oblien workspace or the API staging
  // dir) before we got here. We re-run the authoritative scan for that session
  // and feed it through the SAME buildPreparedConfig core as repo/local, then
  // carry `uploadSessionId` in the config so the deploy adopts that source.
  const initializeFromUpload = useCallback(
    async (
      sessionId: string,
      context?: { projectId?: string; stack?: string; packageManager?: string; name?: string },
    ): Promise<{ success: boolean; error?: string; errorType?: string }> => {
      try {
        let project: PersistedProject = null;
        let projectEnvState: ProjectEnvEditState | null = null;
        if (context?.projectId) {
          const loaded = await loadPersistedProjectState(context.projectId);
          project = loaded.project;
          projectEnvState = loaded.envState;
          if (!project) {
            return { success: false, error: "Project was not found", errorType: "api_error" };
          }
        }

        // Always read declared release commands, even when the operator chose
        // the stack. Stack selection still owns the build defaults below.
        const scan = await folderApi.scan(sessionId, { includeEnv: true });
        if ((scan as { error?: string })?.error) {
          return { success: false, error: (scan as { error?: string }).error, errorType: "api_error" };
        }
        let response: PrepareProjectResponse;
        let name: string;

        const stackDef: StackDefinition | undefined = context?.stack
          ? (STACKS[context.stack as StackId] as StackDefinition)
          : undefined;
        if (context?.stack && stackDef && !(context.stack === "docker-compose" && scan.services?.length)) {
          name = context.name || "app";
          const pm = context.packageManager || "npm";
          response = {
            repository: {
              name,
              full_name: name,
              owner: { login: "upload" },
              private: true,
              default_branch: "main",
            },
            stack: context.stack,
            projectType: "app",
            category: stackDef.category,
            packageManager: pm,
            installCommand: "",
            buildCommand: stackDef.defaultBuildCommand ?? "",
            startCommand: stackDef.defaultStartCommand ?? "",
            releaseCommands: scan.releaseCommands,
            roles: scan.roles,
            configDiagnostics: scan.configDiagnostics,
            workerPlan: scan.workerPlan,
            buildImage: getBuildImage(context.stack as StackId, pm),
            outputDirectory: stackDef.outputDirectory ?? "",
            rootDirectory: "",
            productionPaths: stackDef.productionPaths ? [...stackDef.productionPaths] : [],
            port: stackDef.defaultPort ?? 3000,
            services: undefined,
          } as unknown as PrepareProjectResponse;
        } else {
          name = scan.name || context?.name || "app";
          // Adapt the flat scan result into the prepare-shaped response the
          // shared config builder consumes.
          response = {
            repository: {
              name,
              full_name: name,
              owner: { login: "upload" },
              private: true,
              default_branch: "main",
            },
            stack: scan.stack,
            projectType: scan.projectType,
            category: scan.category,
            packageManager: scan.packageManager,
            installCommand: scan.installCommand,
            buildCommand: scan.buildCommand,
            startCommand: scan.startCommand,
            releaseCommands: scan.releaseCommands,
            roles: scan.roles,
            buildImage: scan.buildImage,
            runtimeVersion: scan.runtimeVersion ?? null,
            runtimeImage: scan.runtimeImage ?? null,
            outputDirectory: scan.outputDirectory,
            rootDirectory: scan.rootDirectory,
            productionPaths: scan.productionPaths,
            port: scan.port,
            services: scan.services,
            rootEnv: scan.rootEnv,
            openshipEnvKeys: scan.openshipEnvKeys,
            // The upload scan reads the tarball's openship.json too, so a refused
            // field has to reach the wizard from here as well (#641).
            configDiagnostics: scan.configDiagnostics,
            unsupportedCompose: scan.unsupportedCompose,
            workerPlan: scan.workerPlan,
          } as unknown as PrepareProjectResponse;
        }

        setConfig((prev) =>
          buildPreparedConfig(
            { ...seedLoadedProjectEnv(prev, context?.projectId, projectEnvState, false), workspaceId: scan.workspaceId, serverId: scan.serverId },
            {
              response,
              project,
              repoName: name,
              owner: "upload",
              branch: "main",
              branches: [],
              projectId: context?.projectId,
              uploadSessionId: sessionId,
            },
          ),
        );

        return { success: true };
      } catch (err) {
        const errorMessage = getApiErrorMessage(err, "Failed to load the uploaded folder");
        return {
          success: false,
          error: errorMessage,
          errorType: err instanceof ApiError ? "api_error" : "network_error",
        };
      }
    },
    [buildPreparedConfig],
  );

  // ── Config edit: hydrate from the SAVED project, no repo re-detection ───────
  // Used for the wizard's "Edit" (mode=config). Reconstructs a prepare-shaped
  // response from the persisted project + service rows (buildSavedProjectResponse)
  // and runs it through the SAME buildPreparedConfig core the repo/local detection
  // paths use — so single-app, services, and monorepo edits share one code path.
  // Nothing re-clones the repo, the wizard opens instantly, and a DB-defined
  // compose stack can never collapse to a single app just because the repo has
  // no committed compose file (the services come from the DB, not detection).
  const initializeFromProject = useCallback(
    async (
      projectId: string,
      context?: { branch?: string; reviewCompose?: boolean },
    ): Promise<{
      success: boolean;
      error?: string;
      errorType?: string;
      /** The target this project already had, or `null` if it has none yet. The page
       *  gates its target seeders on this: pinned when saved, seeded when not. */
      savedTarget?: DeployTarget | null;
    }> => {
      try {
        const loaded = await loadPersistedProjectState(projectId);
        const project = loaded.project;
        if (!project) {
          return { success: false, error: "Project was not found", errorType: "api_error" };
        }

        // Always pull the saved service rows — they're the source of truth for
        // whether this is a services/monorepo project (buildSavedProjectResponse
        // derives the shape from them). Fetching for a plain app is a cheap empty
        // list and removes any dependency on the getInfo-derived projectType.
        const svcRes = await servicesApi.list(projectId);
        if (!Array.isArray(svcRes?.services) || svcRes.success === false) throw new Error("Failed to load project services");
        const serviceRows = svcRes.services;

        // The shared loader makes this a data-loss-sensitive boundary: a failed
        // env read fails initialization rather than masquerading as an empty env.
        const envState = loaded.envState!;

        const savedResponse = buildSavedProjectResponse(project, serviceRows);
        const savedComposeServices = snapshotComposeServices(projectId, savedResponse.services, serviceRows);
        if (savedResponse.stack === "cloudflare-worker" && project.deployTarget === "cloudflare")
          savedResponse.workerPlan = savedWorkerPlan(project.cloudflareRelease);
        let response: PrepareProjectResponse = savedResponse;
        const repoName = project.gitRepo || project.name || "project";
        const branch = project.savedImagesOnly ? "" : context?.branch || (typeof project.gitBranch === "string" ? project.gitBranch : "");
        if (context?.reviewCompose) {
          const source: PrepareProjectSource = project.localPath
            ? { source: "local", path: project.localPath }
            : { source: "git", provider: project.gitProvider ?? DEFAULT_GIT_PROVIDER, owner: project.gitOwner, repo: project.gitRepo, branch,
                serverId: project.serverId ?? undefined };
          response = await deployApi.prepare({
            ...source,
            projectId,
            rootDirectory: project.rootDirectory || undefined,
            ...scanComposePath(undefined, project),
          });
          if (response.error) throw new Error(response.error);
          if (!response.composeRevision || !response.services?.length) {
            throw new Error("The Compose configuration could not be loaded. Try again before deploying.");
          }
        }

        const { savedTarget, savedPlacement } = projectPlacement(project);

        setConfig((prev) => {
          // Guard: don't let an EMPTY service-row fetch collapse an already-loaded
          // multi-service config to single-app. The DeploymentProvider is shared
          // across /build/[id] and /deploy/[slug] (one layout), so arriving here
          // from a compose deploy's build page means `prev` already holds that
          // deployment's services — the freshest, most complete source. Keep it
          // when the DB returned nothing (rows can lag a just-started deploy).
          const prevHoldsThisMultiProject =
            prev.projectId === projectId &&
            (prev.projectType === "services" || prev.projectType === "monorepo") &&
            ((prev.services?.length ?? 0) > 0 || (prev.monorepoApps?.length ?? 0) > 0);
          if (!context?.reviewCompose && serviceRows.length === 0 && prevHoldsThisMultiProject) {
            return {
              ...prev,
              projectId,
              releaseCommands: project.releaseCommands ?? undefined,
              roles: project.roles ?? undefined,
              githubChecks: project.githubChecks ?? undefined,
              // The successful env read is authoritative even when empty. Keeping
              // stale rows here would turn a later save into unintended upserts.
              envVars: envState.rows,
              projectEnvBaseline: envState.baseline,
              // A build snapshot can render the editor while service rows lag.
              // Never recreate previously persisted rows from a masked draft.
              savedComposeServices: prev.services.some(service => service.serviceId) || prev.savedComposeServices?.services.size
                ? undefined : savedComposeServices,
              ...savedPlacement,
            };
          }

          return {
            ...buildPreparedConfig(prev, {
              response,
              project,
              repoName,
              // Non-empty owner keeps the page's `!config.owner` guard satisfied;
              // local-sourced projects use the "local" sentinel (matches initializeFromLocal).
              provider: project.gitProvider,
              owner: project.gitOwner || (project.localPath ? "local" : repoName),
              branch,
              branches: branch ? [branch] : [],
              branchPage: 0,
              branchesHasMore: Boolean(project.gitOwner && project.gitRepo),
              projectId,
              localPath: project.localPath || undefined,
            }),
            // buildPreparedConfig (shared with detection) doesn't load production
            // env — overlay the saved values we fetched above.
            envVars: envState.rows,
            projectEnvBaseline: envState.baseline,
            savedComposeServices,
            // Repo-less catalog app: deploys from its saved service rows with no
            // git source (the deploy guards treat this like local/upload).
            isApp: Boolean((project as { isApp?: boolean }).isApp),
            appTemplateId: (project as { appTemplateId?: string }).appTemplateId,
            // Where this project already runs. Server-resolved (one rule, shared with
            // the project cards) and applied AFTER the buildPreparedConfig spread so it
            // wins — that core reseeds stack defaults and would otherwise leave
            // DEFAULT_CONFIG's "cloud" standing. The page's target seeders are gated on
            // this having landed; before it existed they were gated on a comment that
            // claimed it, and a saved project's deploy went out addressed to "cloud".
            ...savedPlacement,
          };
        });

        return { success: true, savedTarget };
      } catch (err) {
        return {
          success: false,
          error: getApiErrorMessage(err, "Failed to load project settings"),
          errorType: err instanceof ApiError ? "api_error" : "network_error",
        };
      }
    },
    [buildPreparedConfig],
  );

  return {
    config,
    isRescanning,
    setConfig,
    updateConfig,
    updateOptions,
    initializeFromRepo,
    initializeFromLocal,
    initializeFromUpload,
    initializeFromProject,
    rescanWithComposePath,
    rescanWithBranch,
  };
}
