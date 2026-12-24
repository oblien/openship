import { api, type RequestOptions } from "./client";
import type { DeploymentHostingDomain, ComposeChanges, DeploymentPage, ListDeploymentsInput } from "@repo/contracts";
import { endpoints } from "./endpoints";
import type {
  StackId,
  ComposeAdvanced,
  ComposeEnvironmentMeta,
  RoutingConfig,
  OpenshipResourceTier,
  OpenshipReadiness,
  WorkloadType,
  StackRole,
} from "@repo/core";
import type {
  CloudResourceTier,
  CloudResourceCustom,
  PublicEndpoint,
  PortCheckUI,
  OutputCheckUI,
} from "@/context/deployment/types";

/** How a rollback to a given deployment would run — see the API's restore plan. */
export interface RestorePlanUI {
  /** `redeploy-pinned` = instant (reuses the retained image), `unit-swap` =
   *  instant (restarts the retained unit), `reacquire-image` = pulls the frozen
   *  registry reference again, `rebuild` = builds the commit again,
   *  `ineligible` = can't be restored (already active, not successful). */
  mode: "redeploy-pinned" | "unit-swap" | "reacquire-image" | "rebuild" | "ineligible";
  /** True when the restore clones the repo (so it needs GitHub access). */
  needsRepository: boolean;
  /** Services that must rebuild because their image aged out. */
  rebuildServices: string[];
  /**
   * Which env keys the release's frozen snapshot would change, and how it lands.
   * KEYS ONLY — the API never sends values here. Absent when the plan is
   * ineligible or the preview couldn't be derived.
   */
  env?: {
    /** `overlay` = frozen shadows matching keys; `replace` = frozen used
     *  verbatim (keys added since are dropped); `unchanged` = the container is
     *  restarted, not recreated. */
    strategy: "overlay" | "replace" | "unchanged";
    changes: Array<{
      key: string;
      direction: "frozen-wins" | "removed-since" | "added-since";
      /** Defined per-service today but captured unscoped — one value would
       *  land on every service. */
      scopeAmbiguous?: boolean;
      serviceName?: string;
    }>;
    /** Count BEFORE the cap — show this, not `changes.length`. */
    totalChanges: number;
    truncated: boolean;
  };
  /** Services that exist today but not in this release. They keep running. */
  untouchedServices: string[];
  code?: string;
  reason?: string;
}

export type PrepareProjectSource = { projectId?: string; includeEnv?: boolean; rootDirectory?: string } & (
  | {
      source?: "git" | "github";
      provider?: string;
      serverId?: string;
      owner: string;
      repo: string;
      branch?: string;
      force?: string | boolean;
      /** Pin the compose file location (file or directory) instead of detecting the root. */
      composePath?: string;
      /** Env already configured for this deploy, for compose interpolation. */
      env?: Record<string, string>;
    }
  | {
      source: "local";
      path: string;
      composePath?: string;
      /** Env already configured for this deploy, for compose interpolation. */
      env?: Record<string, string>;
    });

export interface PrepareComposeService {
  /** Set only when this service was hydrated from a PERSISTED row (an edit / redeploy
   *  of a project that already exists), never by a fresh compose scan. Its presence is
   *  what tells the env editor a stored-env reveal is possible for this service. */
  serviceId?: string;
  name: string;
  image?: string;
  build?: string;
  dockerfile?: string;
  buildArgs?: Record<string, string | null>;
  ports: string[];
  /** Container ports from the compose file's `expose:` — not published to the host. */
  expose?: string[];
  dependsOn: string[];
  environment: Record<string, string>;
  /** Parser-owned expressions; preview values are not a replacement for their source. */
  environmentTemplates?: Record<string, string>;
  environmentMeta?: Record<string, ComposeEnvironmentMeta>;
  volumes: string[];
  command?: string;
  commandArgv?: string[] | null;
  restart?: string;
  advanced?: ComposeAdvanced;
  exposed?: boolean;
  exposedPort?: string;
  domain?: string;
  customDomain?: string;
  domainType?: "free" | "custom";
  /** Source scans and saved rows may carry numeric ports. Normalize these to
   * UI endpoints before editing or serializing a deployment request. */
  publicEndpoints?: Array<Omit<Partial<PublicEndpoint>, "port"> & { port?: number | string | null }>;
}

export interface PrepareAppConfig {
  stack: StackId;
  projectType: "app" | "docker" | "services" | "monorepo";
  category: string;
  packageManager: string;
  buildCommand: string;
  installCommand: string;
  runtimeInstallCommand?: string;
  startCommand: string;
  buildImage: string;
  runtimeVersion?: string | null;
  runtimeImage?: string | null;
  outputDirectory: string;
  rootDirectory: string;
  productionPaths: string[];
  port: number;
  hasServer?: boolean;
  hasBuild?: boolean;
}

export interface PrepareSingleAppCandidate extends PrepareAppConfig {
  hasServer: boolean;
  hasBuild: boolean;
}

/** One deployable sub-app discovered inside a monorepo. */
export interface PrepareMonorepoApp {
  suggested?: boolean;
  enabled?: boolean;
  exposed?: boolean;
  environment?: Record<string, string>;
  publicEndpoints?: Array<{
    port?: number;
    domain?: string;
    customDomain?: string;
    domainType?: string;
  }>;
  id: string;
  name: string;
  rootDirectory: string;
  stack: StackId;
  category: string;
  packageManager: string;
  buildCommand: string;
  installCommand: string;
  runtimeInstallCommand?: string;
  startCommand: string;
  buildImage: string;
  outputDirectory: string;
  productionPaths: string[];
  port: number;
}

/** Shared workspace metadata when the repo root declares pnpm/npm/yarn workspaces. */
export interface PrepareMonorepoWorkspace {
  packageManager: string;
  /**
   * Initial suggested prepare command — runs ONCE at the repo root
   * before per-app builds. Detector seeds with the workspace install;
   * user can chain codegen / schema sync with `&&`.
   */
  prepareCommand: string;
}

/** One Compose key the scan found that OpenShip does not apply to the service. */
export interface PrepareComposeUnsupportedField {
  service: string;
  /** The key as the Compose file spells it (`cap_add`, `working_dir`). */
  field: string;
  /** Operator-facing explanation written by the API parser. */
  reason: string;
}

export interface PrepareProjectResponse extends PrepareAppConfig {
  workerPlan?: import("@repo/contracts").WorkerPlan;
  repository: {
    name: string;
    full_name: string;
    owner?: { login: string };
    private: boolean;
    default_branch: string;
    selected_branch?: string;
    clone_url?: string;
    html_url?: string;
    branches?: Array<{ name: string }>;
    branches_has_more?: boolean;
  };
  singleAppCandidate?: PrepareSingleAppCandidate;
  /** The compose path this scan used (request value, or the one openship.json
   *  declared). Absent when the root was detected normally. */
  composePath?: string;
  composeRevision?: string;
  composeChanges?: ComposeChanges;
  services?: PrepareComposeService[];
  monorepoApps?: PrepareMonorepoApp[];
  monorepoWorkspace?: PrepareMonorepoWorkspace;
  rootEnv?: Record<string, string>;
  /** Names explicitly declared under openship.json `env` (values stay masked). */
  openshipEnvKeys?: string[];
  /** Routing config parsed from the repo's vercel.json (persisted on the project). */
  routing?: RoutingConfig;
  // ── Declared overlay (repo-root openship.json) — present only when the repo
  //    ships the file. Seed wizard defaults; absent → detection is unchanged. ──
  /** Declared serve mode ("static" ⇒ no server). Seeds `options.hasServer`. */
  productionMode?: "host" | "static" | "standalone";
  /** Declared runtime workload ("web"|"worker"|"static", #538). Wins over
   *  `productionMode` — seeds `options.workloadType` directly so a repo whose
   *  openship.json declares `workload: worker` lands on the worker selection. */
  workloadType?: WorkloadType;
  /** Declared runtime isolation. Seeds `runtimeMode` for a brand-new deploy. */
  runtimeMode?: "bare" | "docker";
  /** Declared project domains, normalized to the create shape. Seed endpoints. */
  publicEndpoints?: Array<{
    domain?: string;
    customDomain?: string;
    domainType?: "free" | "custom";
    port?: number;
    targetPath?: string;
  }>;
  /** Declared cloud sizing (tier OR explicit cpu/mem/disk). Seeds resource tier. */
  /** Tier ids come from @repo/core (OpenshipResourceTier) — not re-spelled here. */
  resources?: {
    tier?: OpenshipResourceTier;
    cpuCores?: number;
    memoryMb?: number;
    diskMb?: number;
  };
  /**
   * Declared readiness gate. Seeds the wizard's Health section; absent (the
   * common case) leaves it off, which is also what the pipeline does.
   */
  readiness?: OpenshipReadiness;
  /** Ordered commands required before activating a single-app release. */
  releaseCommands?: string[] | null;
  /** Declared runtime roles; absent means web only, a declared [] means none. */
  roles?: StackRole[] | null;
  /** Source-scan suggestions; enabling roles requires an explicit selection. */
  rolePresets?: StackRole[] | null;
  /**
   * What the repo's openship.json parse refused (#641). Advisory — the deploy
   * runs either way, on the fields that did parse. Reaches the wizard without a
   * controller change because /deployments/prepare spreads ProjectInfo raw.
   */
  configDiagnostics?: { errors: string[]; warnings: string[]; wholeFile?: true };
  /**
   * Compose keys the file declares that OpenShip does not apply. Advisory: the
   * services still deploy without them. Keys that would change what deploys
   * refuse the scan instead and never arrive here.
   */
  unsupportedCompose?: PrepareComposeUnsupportedField[];
  error?: string;
  current_status?: string;
  exists?: boolean;
}

/* ------------------------------------------------------------------ */
/*  Deploy / Build API                                                */
/* ------------------------------------------------------------------ */

export const deployApi = {
  /** List all deployments for the authenticated user */
  getAll: (opts?: ListDeploymentsInput, signal?: AbortSignal) =>
    api.get<DeploymentPage>(endpoints.deploy.list, { params: opts, signal }),

  /** Cancel a deployment */
  cancel: (id: string) =>
    api.post<{
      success: boolean;
      pending: boolean;
      status: "cancelling" | "cancelled";
      message: string;
      error?: string;
    }>(endpoints.deploy.cancel(id)),

  /** Delete a deployment */
  deleteDeployment: (id: string) => api.delete<any>(endpoints.deploy.delete(id)),

  /** Reject a partial deployment and restore previous active deployment if available */
  reject: (id: string) => api.post<any>(endpoints.deploy.reject(id)),

  /** Keep (confirm) a partial deployment that is awaiting a decision — clears
   *  the pending marker so it stops reading as "Action Required". */
  keep: (id: string) => api.post<any>(endpoints.deploy.keep(id)),

  /** Dismiss an advisory port-check for `target` (the exposed port for a
   *  single-app, or the service id for a compose service) so it won't re-nag
   *  after a refresh. */
  skipPortCheck: (id: string, target: number | string) =>
    api.post<{ success: boolean }>(endpoints.deploy.skipPortCheck(id), { target }),

  /** Live, on-demand port-reachability audit of a PROJECT's active deployment
   *  (advisory) — powers the Domains tab's "port not reachable" hint. */
  checkPorts: (projectId: string) =>
    api.post<{ data: PortCheckUI[] }>(endpoints.projects.portCheck(projectId)),

  /** Live, on-demand static-output audit of a PROJECT's active deployment
   *  (advisory; static apps) — powers the Domains tab's "no output at path" hint. */
  checkOutput: (projectId: string) =>
    api.post<{ data: OutputCheckUI[] }>(endpoints.projects.outputCheck(projectId)),

  /** Roll back to a previous successful deployment. The orchestrator resolves
   *  HOW at call time — instant from the retained image, or a rebuild from the
   *  target's commit — so this never fails just because an artifact aged out. */
  rollback: (id: string) => api.post<any>(endpoints.deploy.rollback(id)),

  /** How a rollback to this deployment WOULD run, for the confirm dialog's copy.
   *  Read-only; safe to call when the menu opens. */
  restorePlan: (id: string) => api.get<{ data: RestorePlanUI }>(endpoints.deploy.restorePlan(id)),

  /** Pin / unpin a deployment. Pinned deployments are exempt from the
   *  retention prune — their artifact stays rollback-restorable
   *  indefinitely. Hard-capped at 10 per project. */
  pin: (id: string, pinned: boolean) => api.post<any>(`deployments/${id}/pin`, { pinned }),

  /** Trigger a redeploy. Pass `useExistingCommit: true` to rebuild from
   *  the SAME commit SHA the old deployment used (fallback path when the
   *  rollback artifact has been pruned). Omitting it (or passing false)
   *  rebuilds against the latest commit on the branch — the default
   *  "redeploy" semantic. */
  redeploy: (id: string, opts?: { useExistingCommit?: boolean; composeRevision?: string }) =>
    api.post<any>(`deployments/${id}/redeploy`, opts ?? {}),

  /**
   * Project-level deploy trigger. Used by the "Force redeploy (rebuild
   * all services)" button — passing `forceAll: true` overrides the
   * webhook's smart per-service routing and rebuilds every enabled
   * service. The branch / commit are resolved server-side from the
   * project's git settings.
   */
  trigger: (body: {
    projectId: string;
    branch?: string;
    commitSha?: string;
    environment?: string;
    forceAll?: boolean;
    serviceIds?: string[];
    /** Smart per-service routing for a manual multi-service redeploy: rebuild
     *  only the services whose files changed since the active deployment. */
    smartRoute?: boolean;
    updateRevision?: string;
    /** Refresh: re-apply the current env to the active deployment — no git
     *  pull, no rebuild. Recreates env-changed services from their existing
     *  images. */
    refresh?: boolean;
    composeRevision?: string;
  }) =>
    // Longer timeout than the 15s default: the trigger does synchronous git/DNS
    // pre-work (and proxies to the SaaS for cloud projects) before returning the
    // new deployment id, and losing that id means losing the redirect.
    api.post<any>("deployments", body, { timeout: 60_000 }),

  /** Resolve project info from GitHub repo or local path - detects stack */
  prepare: (body: PrepareProjectSource) =>
    api.post<PrepareProjectResponse>(endpoints.deploy.prepare, body),

  /** Create deployment + build session for an existing project */
  buildAccess: (payload: {
    projectId: string;
    workerChange?: Pick<
      import("@repo/core").WorkerChange,
      "previous" | "next" | "activeId" | "secretActions"
    >;
    hostingDomains?: DeploymentHostingDomain[];
    routingDns?: Array<{ hostname: string; credentialId: string; replacement?: string }>;
    composeRevision?: string;
    branch?: string;
    environment?: string;
    envVars?: Record<string, string>;
    /** Masked root .env rows explicitly selected for trusted server-side import. */
    sourceEnvKeys?: string[];
    envPhases?: import("@repo/core").EnvPhases;
    publicEndpoints?: Array<{
      port?: string;
      targetPath?: string;
      domain: string;
      customDomain: string;
      domainType: "free" | "custom";
    }>;
    buildStrategy?: "server" | "local";
    deployTarget?: import("@repo/core").DeployTarget;
    serverId?: string;
    /** Folder-upload deploy: adopt the uploaded source (workspace / staging dir). */
    uploadSessionId?: string;
    runtimeMode?: "bare" | "docker";
    serviceDeploymentMode?: "services" | "single";
    services?: Array<{
      name: string;
      image?: string;
      build?: string;
      dockerfile?: string;
      buildArgs?: Record<string, string | null>;
      advanced?: ComposeAdvanced;
      ports?: string[];
      dependsOn?: string[];
      environment?: Record<string, string>;
      volumes?: string[];
      command?: string;
      commandArgv?: string[];
      restart?: string;
      exposed?: boolean;
      exposedPort?: string;
      domain?: string;
      customDomain?: string;
      domainType?: "free" | "custom";
    }>;
    cloudResourceTier?: CloudResourceTier;
    cloudResourceCustom?: CloudResourceCustom;
    /** Per-deploy clone location for a server target. "server" clones on the
     *  build host (relay on desktop, token otherwise); default clones on the
     *  API host and transfers. The API gates + falls back as needed. */
    cloneStrategy?: "api-host" | "server";
  }) => api.post<any>(endpoints.deploy.buildAccess, payload),

  /** Poll build status */
  getBuildStatus: (deploymentId: string, options?: RequestOptions) =>
    api.get<any>(endpoints.deploy.buildStatus(deploymentId), options),

  /** Start a build by deployment ID */
  buildStart: (deployment_id: string) => api.post<any>(endpoints.deploy.buildStart(deployment_id)),

  /** Re-deploy an existing deployment */
  buildRedeploy: (deployment_id: string, options?: { reuseBuild?: boolean; composeRevision?: string }) =>
    api.post<any>(endpoints.deploy.buildRedeploy(deployment_id), options),

  /** Check SSL certificate status for a domain */
  sslStatus: (domain: string) => api.post<any>(endpoints.deploy.sslStatus, { domain }),

  /** Renew SSL certificate */
  sslRenew: (domain: string, includeWww = false) =>
    api.post<any>(endpoints.deploy.sslRenew, { domain, includeWww }),

  /** Respond to a pipeline prompt (e.g. port conflict) */
  buildRespond: (deploymentId: string, action: string) =>
    api.post<any>(endpoints.deploy.buildRespond(deploymentId), { action }),
};
