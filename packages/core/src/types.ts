/**
 * Shared TypeScript types used across apps and packages.
 */

/* ---------- Deployment ---------- */

export type DeploymentStatus =
  | "queued"
  | "building"
  | "deploying"
  | "ready"
  | "failed"
  | "cancelled"
  | "partial_failure"
  | "action_required"
  | "rejected"
  | "no_changes"
  | "reconciling";

export type Environment = "production" | "preview" | "development";

import { CLOUD_ACCOUNT_PROVIDER_IDS, isHostedTarget } from "./providers/accounts";
import type { StackId, Language } from "./stacks";

/** Framework / stack identifier - derived from STACKS registry */
export type Framework = StackId;

/** Programming language - derived from LANGUAGES registry */
export type LanguageId = Language;

/**
 * Package manager identifier.
 * JS has npm/yarn/pnpm/bun, Go has go, Rust has cargo, Python has pip/poetry/uv, etc.
 * Kept as a string (not union) because new package managers can be added to LANGUAGES.
 */
export type PackageManager = string;

export type ProductionMode = "host" | "static" | "standalone";

/**
 * Build strategy - where the build process runs.
 *   "server" → Build in the workspace/cloud (default)
 *   "local"  → Build on the host machine
 */
export type BuildStrategy = "server" | "local";

/**
 * Deploy target - where the application runs after build.
 *   "local"  → This machine (desktop/dev)
 *   "server" → User's remote server via SSH (selfhosted)
 *   "cloud"  → Oblien cloud workspace
 *   "cluster" → Workloads on a connected cluster
 *   Providers with hosting capabilities add their own managed targets.
 */
export const DEPLOY_TARGETS = [
  "local", "server", "cloud", "cluster",
  ...CLOUD_ACCOUNT_PROVIDER_IDS.filter(isHostedTarget),
] as const;
export type DeployTarget = (typeof DEPLOY_TARGETS)[number];

/**
 * A project's deploy target, derived from its durable infrastructure bindings.
 *
 * There is deliberately no `deployTarget` column — see the schema notes on
 * `project.workspaceId` and `project.serverId`, which already determine this fact;
 * storing it too would be a second source of truth for the same thing. This function is
 * where that rule lives, so the access URL, the payload the deploy wizard hydrates from,
 * and the deploy resolver cannot drift into disagreeing about where a project runs.
 *
 * `"local"` is the ABSENCE of a binding, not a fallback: it means this box, which is a
 * first-class, separately pickable target.
 */
export function deriveProjectDeployTarget(project: {
  cloudflareRelease?: import("./managed-release").CloudflareReleaseDestination | null;
  awsRelease?: import("./providers/aws/release").AwsReleaseDestination | null;
  workspaceId?: string | null;
  serverId?: string | null;
  clusterId?: string | null;
}): DeployTarget {
  if (project.cloudflareRelease) return "cloudflare";
  if (project.awsRelease) return "aws";
  if (project.workspaceId) return "cloud";
  if (project.clusterId) return "cluster";
  if (project.serverId) return "server";
  return "local";
}

/**
 * Runtime mode - how the application process is managed.
 *   "bare"   → Direct process on the host (pm2 / systemd / nohup)
 *   "docker" → Container-based via Docker daemon
 */
export type RuntimeMode = "bare" | "docker";

export type AdapterType = "docker" | "oblien";

export type SleepMode = "auto_sleep" | "always_on";

export type DomainStatus = "pending" | "active" | "failed" | "removing";

export type SslStatus = "none" | "provisioning" | "active" | "expired" | "error";

/* ---------- Billing ---------- */

export type PlanId = "free" | "pro" | "team";

export type SubscriptionStatus = "active" | "canceled" | "past_due";

export type UsageMetric = "build_minutes" | "bandwidth_gb" | "deployments";

/* ---------- Auth ---------- */

export type UserRole = "user" | "admin";

export type TeamRole = "owner" | "admin" | "member";

/* ---------- API Responses ---------- */

export interface ApiResponse<T = unknown> {
  data?: T;
  error?: string;
  message?: string;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  total: number;
  page: number;
  perPage: number;
}

/* ---------- Docker Compose ---------- */

/**
 * A container healthcheck as authored in compose (`services.<name>.healthcheck`),
 * shaped after the Docker Engine Healthcheck object. `test` is either a shell
 * string (compose `test: "curl ..."`) or an array. The compose parser reduces an
 * array to bare argv, but an array reaching the runtime MAY still carry its
 * original `CMD` / `CMD-SHELL` / `NONE` prefix — app-catalog services and API
 * callers pass compose's own form through verbatim — so the runtime honors both
 * (see `toDockerHealthcheck`) and no producer has to normalize first. Durations
 * stay as compose strings ("30s", "1m30s") — the runtime converts them to
 * nanoseconds at container-create time. `disable` mirrors compose
 * `healthcheck.disable: true` (turns off an image's baked-in check → Docker
 * `Test: ["NONE"]`).
 */
export type ComposeHealthcheck = {
  test?: string | string[];
  interval?: string;
  timeout?: string;
  retries?: number;
  startPeriod?: string;
  disable?: boolean;
};

/**
 * GPU request authored in a compose file (`deploy.resources.reservations.devices` with a `gpu`
 * capability, or the short form `gpus: all`). Docker has no "GPU" field of its own: what it takes is
 * `HostConfig.DeviceRequests`, and that is what the Docker runtime builds from this (see
 * `toDeviceRequests` in the adapters). Compose spells the count as an integer or the word `all`.
 *
 * Only NVIDIA is supported. Unsupported drivers are refused, never silently dropped.
 */
export interface ComposeGpu {
  /** Device driver. Only `nvidia` is supported. */
  driver?: string;
  /** `"all"` or a non-negative integer. Mutually exclusive with `deviceIds`. */
  count?: "all" | number;
  /** Specific GPU ids/UUIDs (compose `device_ids`). */
  deviceIds?: string[];
  /** Compose `capabilities`, e.g. `["gpu"]`, `["gpu","compute","utility"]`. */
  capabilities?: string[];
  /** Driver options from Compose's device reservation. */
  options?: Record<string, string>;
}

/** Live Docker GPU configuration; an empty object records that neither was set. */
export type ComposeGpuConfig = Pick<ComposeAdvanced, "gpus" | "runtime">;

/**
 * Extended compose fields that don't warrant their own first-class columns.
 * Stored as ONE JSONB blob (`service.advanced`) and nested inside the drift
 * `ComposeServiceSpec` so 3-way reconciliation covers it like any other
 * compose-owned field. Grows per phase (labels, entrypoint, extra_hosts, dns,
 * cap_add, …); because it's JSONB, every addition is a pure TS shape-widening —
 * no migration. Runtimes that can't honor a key (e.g. the cloud runtime for
 * host-level options) warn-and-drop rather than fail. Lives in @repo/core so
 * both @repo/db (storage) and @repo/adapters (runtime) can share one definition.
 */
/**
 * Openship's own DEPLOY-TIME readiness gate — the sibling of, and NOT the same
 * thing as, `ComposeHealthcheck` above.
 *
 *   ComposeHealthcheck  = the Docker HEALTHCHECK directive. An arbitrary command
 *                         ("pg_isready", "curl -f /health") that the DAEMON runs
 *                         on an interval, forever, to mark a container
 *                         healthy/unhealthy. Custom conditions, continuous.
 *   OpenshipReadiness   = "did this thing actually come up?", asked ONCE by the
 *                         deploy pipeline between "started" and "ready". A port
 *                         that accepts a connection (optionally an HTTP path that
 *                         answers < 500), a static site whose doc-root has a
 *                         servable index, and/or a container that didn't fall into
 *                         a restart loop. It is the only one that can hold up — or
 *                         veto — a deploy.
 *
 * EVERYTHING HERE IS OFF BY DEFAULT, and that is the point. Omit the block and a
 * deploy does no post-start waiting whatsoever: activate → route → ready. The
 * pipeline still runs *advisory* probes once the deploy is live (`auditPorts` →
 * `meta.portCheck`, `auditStaticOutput` → `meta.outputCheck`, both re-runnable on
 * demand), so "is it listening?" and "will it 404?" are answered without a gate
 * that can delay or fail a working deploy.
 *
 * Turn these on when you want the deploy itself to refuse to go green — e.g. a
 * release pipeline that must not advance on a broken build.
 *
 * Settable per PROJECT (the project's `readiness` column) and per compose SERVICE
 * (`service.advanced.readiness`, which overrides the project's for that service).
 */
export type OpenshipReadiness = {
  /**
   * Probe the workload after start and wait for it to answer — a port for a
   * running process, servable files for a static site. `false`/absent ⇒ no probe
   * is issued at all (the default).
   */
  enabled?: boolean;
  /**
   * Require an HTTP GET to this path to answer below 500. Omit to accept a bare
   * TCP connection, which also passes for non-HTTP services. Ignored by the
   * static-file probe, which checks the doc-root instead.
   */
  path?: string;
  /** Port to probe. Defaults to the workload's own port. */
  port?: number;
  /** How long to wait for the workload to answer. Default 45. */
  timeoutSeconds?: number;
  /**
   * Watch the container for a restart loop before reporting ready. Independent of
   * `enabled` — this reads the runtime (so it also covers remote/SSH targets)
   * rather than dialing anything. `false`/absent ⇒ not watched.
   */
  stabilization?: boolean;
  /** How long to watch for a restart loop. Default 15. */
  stabilizationSeconds?: number;
  /**
   * What a failed check does.
   *   "warn" (default) — the deploy stays `ready` and carries an
   *                      action-required warning. Never destroys anything.
   *   "fail"           — the deploy fails and reverts to the previous
   *                      deployment, which keeps serving.
   */
  onFailure?: OpenshipReadinessFailureAction;
};

export type OpenshipReadinessFailureAction = "warn" | "fail";

export const OPENSHIP_READINESS_FAILURE_ACTIONS: readonly OpenshipReadinessFailureAction[] = [
  "warn",
  "fail",
];

/**
 * `advanced` as sent on a WRITE, rather than as stored.
 *
 * Every key is additionally nullable because the server MERGES this onto the
 * stored blob instead of replacing it (`mergeAdvanced`, below):
 *   omitted → leave the stored value alone
 *   null    → remove that key
 * Replacing wholesale meant any caller that mentioned one key silently dropped the
 * others — and since the update route is MCP-exposed, an agent setting a
 * healthcheck would erase the readiness gate and an app template's config files.
 */
export type ComposeAdvancedPatch = {
  [K in keyof ComposeAdvanced]?: ComposeAdvanced[K] | null;
};

export type ComposeAdvanced = {
  /** Named Dockerfile stage selected by the service’s Compose build declaration. */
  buildTarget?: string | null;
  /** Authored stage expression used to detect source edits independently of environment changes. */
  buildTargetTemplate?: { expression: string };
  /** Long-form Compose startup conditions; short-form dependencies only require
   * container startup. Kept with the imported service snapshot. */
  dependsOnConditions?: Record<string, "service_started" | "service_healthy" | "service_completed_successfully">;
  /**
   * Provenance for a Compose `image:` expression. `resolved` remains in the
   * service's ordinary `image` column for display and rollback snapshots; this
   * record keeps the authored expression so deployment can evaluate it against
   * the final project environment instead of freezing a scan-time value.
   *
   * `unresolvedVariables` describes the scan-time scope. It lets deploy safely
   * reuse a concrete value supplied by the compose-adjacent `.env` file when
   * that file is not part of the runtime environment, while still refusing a
   * genuinely unresolved expression. Internal/compose-owned.
   */
  imageTemplate?: {
    expression: string;
    unresolvedVariables: string[];
    /** Value produced by the compose-adjacent `.env` before project env is
     * overlaid. Used only to recognize an untouched legacy scan during the
     * one-time provenance migration. */
    sourceValue?: string;
  };
  /**
   * Provenance for a Compose `command:` expression (#1613), mirroring
   * `imageTemplate` above: the parser stores the authored expression, and
   * deploy re-evaluates it against the final env instead of freezing the
   * scan-time value. String-form commands keep the raw string; list-form
   * commands keep one expression per argv element, so quoting survives.
   * `sourceValue` is the display string the scan produced (the value stored
   * in `command`), so the drift merge can compare it directly.
   */
  commandTemplate?: {
    expression: string | string[];
    unresolvedVariables: string[];
    sourceValue?: string;
    /** Referenced Compose-adjacent .env defaults, kept internal like the
     * resolved command. They interpolate Cmd without exporting extra variables. */
    sourceEnvironment?: Record<string, string>;
  };
  /**
   * Environment keys whose stored inline value is the original Compose
   * interpolation expression. Values stay in the masked `environment` column;
   * this names-only marker lets deploy resolve them against the final env layers
   * without exposing expressions (which may contain secret defaults) elsewhere.
   * Internal/compose-owned: API clients do not author this field.
   */
  environmentTemplateKeys?: string[];
  /** Inline environment keys explicitly edited, removed, or kept during drift
   * review. Names only; template provenance still controls interpolation. */
  environmentOverrideKeys?: string[];
  /**
   * Build-argument keys whose stored value is the original expression from a
   * raw Compose file. Unlike `buildArgs` received from the CLI (already expanded
   * by `docker compose config`) or a direct API call, these keys are expanded
   * once against the deployment's final build environment.
   *
   * Names only: values remain in `buildArgs`. Compose-owned and safe to
   * round-trip through service/deployment responses.
   */
  buildArgTemplateKeys?: string[];
  /** Names only. ECS stores these arguments as plaintext, so callers need
   * to distinguish Compose interpolation from escaped runtime references. */
  interpolatedTaskFields?: ("entrypoint" | "healthcheck")[];
  healthcheck?: ComposeHealthcheck;
  /** False opts this service out of steady-state outage monitoring and Docker
   * event acceleration. Deployment readiness remains independent. */
  monitoringEnabled?: boolean;
  /**
   * Per-service deploy-time readiness gate, overriding the project's for THIS
   * service. Absent ⇒ inherit the project's; neither ⇒ off.
   *
   * Distinct from `healthcheck` above in both what it asks and what it can do:
   * that one is a daemon-run custom command, this one is the pipeline's one-shot
   * "did it come up?" and is the only one that can fail a deploy.
   */
  readiness?: OpenshipReadiness;
  /**
   * Generated config files bind-mounted (read-only) into this service's
   * container at deploy — seeded from an app template's `files` (e.g. Kong's
   * `kong.yml`, Postgres init `.sql`). Content is resolved at install (generated
   * keys) with `{{publicUrl:…}}` left for deploy-time substitution. JSONB blob —
   * no migration.
   */
  files?: { path: string; content: string }[];
  /**
   * Inline Docker build context for a service that must be BUILT, not pulled
   * (seeded from an app template's `service.build`). At deploy the pipeline
   * materializes `dockerfile` + `files` to a temp context on the orchestrator and
   * runs `docker build` on the deploy host; the resulting image ref feeds the
   * container. `dockerfile`/`files[].content` are resolved at install (generated
   * keys). Mutually exclusive with a pulled `service.image`. JSONB blob — no
   * migration.
   */
  build?: {
    dockerfile: string;
    files?: { path: string; content: string }[];
  };
  /**
   * Per-service cpu/memory caps authored in the compose file, normalized from
   * either the short form (`mem_limit`, `cpus`) or the swarm form
   * (`deploy.resources.limits.{memory,cpus}`). These were silently dropped
   * before — an uploaded compose that asked for 4 GB still got the project-wide
   * value — so a service that declares its own limit now overrides the project
   * default at deploy time. `0`/absent = inherit the project (see
   * UNLIMITED_RESOURCES in ./resources).
   *
   * `swapDisabled` is a Docker-only opt-in (HostConfig.MemorySwap = Memory)
   * that requires a positive effective memory limit. It is NOT compose-owned:
   * compose has no equivalent, so imported services leave it alone.
   */
  resources?: { cpuCores?: number; memoryMb?: number; swapDisabled?: boolean };
  /**
   * GPU this service asks for (compose `deploy.resources.reservations.devices` / `gpus`). Absent = no GPU.
   * Compose-owned: dropping it from the file must release the GPU, so it is swept in
   * COMPOSE_OWNED_ADVANCED_KEYS. A target without a GPU gets a PREFLIGHT WARNING, not a refusal (the
   * operator may have a GPU the probe cannot see; Docker itself still rejects the create if not).
   */
  gpus?: ComposeGpu | ComposeGpu[];
  /** Legacy NVIDIA runtime. Preserve NVIDIA_VISIBLE_DEVICES; this is not `gpus: all`. */
  runtime?: "nvidia";
  /** Private /dev/shm capacity in bytes (Compose shm_size). Does not enable host IPC. */
  shmSize?: number;
  /**
   * Compose `network_mode` — the network namespace this service SHARES instead of
   * getting its own. `"none"`, `"service:<name>"` (a sibling in this stack), or
   * `"container:<id>"`. Absent = the normal case: its own endpoint on the project
   * network. `host` is refused at import, not stored — see compose-namespace.ts
   * for that decision and for the parsing rules.
   *
   * Sharing has consequences the runtime enforces, because Docker rejects the
   * combinations outright: a shared-netns container publishes no ports, joins no
   * network, and carries no DNS alias. Its provider must also be created FIRST,
   * so this doubles as a start-order dependency (`composeNamespaceDependencies`).
   */
  networkMode?: string;
  /**
   * Compose `pid` — the PID namespace to share (`"service:<name>"` /
   * `"container:<id>"`). Same resolution and ordering rules as `networkMode`, and
   * the same `host` refusal; unlike it, sharing a pid namespace costs the service
   * nothing else (it keeps its own network identity, ports, and aliases).
   */
  pidMode?: string;
  /** Docker/Compose hostname-to-address mappings, including host-gateway.
   * Frozen with the service definition for redeploy and rollback. */
  extraHosts?: Record<string, string>;
  /**
   * Custom east-west DNS alias for this service, resolving ALONGSIDE the default
   * `service.name` on the project network — both names reach the container. Set
   * so another service can address this one by a stable, operator-chosen name
   * (e.g. `db` instead of `postgres-1`). Normalized with `normalizeServiceLabel`
   * before it reaches Docker; the single-app equivalent is `project.internal_alias`.
   * An alias existing is not exposure — publish stays loopback-only behind the edge.
   */
  alias?: string;
  /**
   * Compose `entrypoint` — the container's ENTRYPOINT, as argv.
   *
   * The other half of container shape, and it has to distinguish three states that
   * a plain `string[]` expresses exactly:
   *
   *   absent  ⇒ the image's own ENTRYPOINT runs (unchanged).
   *   `[]`    ⇒ CLEAR it (`Entrypoint: []`). This is the deliberate form — pairing
   *             `entrypoint: []` with a `command` is how you run a binary directly
   *             in an image whose ENTRYPOINT is a wrapper — and it used to be the
   *             most silent failure of the lot: `requestsSomething` reads an empty
   *             array as "asks for nothing", so it produced no warning either (#575).
   *   argv    ⇒ replace it (a debug shim, `wait-for-it.sh`, a privilege dropper).
   *
   * No implicit `sh -c`, matching what #332 settled for `command`: a compose string
   * is shell-WORD-SPLIT into argv (`commandToArgv`), so running a shell takes an
   * explicit `sh -c`. Unlike `command` there is no companion text column to keep in
   * step — nothing predates this field, so argv is the only representation.
   */
  entrypoint?: string[];
  /**
   * Compose `stop_signal` — the signal Docker sends to ask this container to shut
   * down (`"SIGINT"`, `"SIGQUIT"`, a bare number). Absent ⇒ Docker's default
   * `SIGTERM`. Maps to the container's top-level `StopSignal`.
   */
  stopSignal?: string;
  /**
   * Compose `stop_grace_period` — how long Docker waits after `stopSignal` before
   * it `SIGKILL`s the container, kept as a compose duration string ("30s", "1m")
   * the runtime rounds to whole seconds for the container's top-level
   * `StopTimeout`. Absent ⇒ Docker's default (10s). Matters for workloads that
   * flush or checkpoint on shutdown and need longer than the default.
   */
  stopGracePeriod?: string;
};

/**
 * Merge an incoming `advanced` patch onto what's stored, so a caller that mentions
 * one key can't erase the others.
 *
 * Semantics, mirroring how a JSON-merge patch behaves:
 *   key absent  → leave the stored value alone
 *   key = null  → remove it
 *   key present → replace that key outright (shallow — see the call site)
 *
 * Lives beside the type it operates on because @repo/db needs it too: the compose
 * sync in service.repo.ts writes this blob and cannot import from apps/api. It is
 * the only thing standing between a partial write and a silently-wiped readiness
 * gate, generated config files, or an east-west alias.
 */
export function mergeAdvanced(
  stored: ComposeAdvanced | null | undefined,
  incoming: unknown,
): ComposeAdvanced {
  const base: ComposeAdvanced = { ...(stored ?? {}) };
  // A non-object (or explicit null) `advanced` means "clear it" — the one way to
  // reset the whole blob, kept because that used to be the only behaviour.
  if (incoming === null || typeof incoming !== "object" || Array.isArray(incoming)) {
    return incoming === undefined ? base : {};
  }
  for (const [key, value] of Object.entries(incoming as Record<string, unknown>)) {
    if (value === null) delete (base as Record<string, unknown>)[key];
    else if (value !== undefined) (base as Record<string, unknown>)[key] = value;
  }
  return base;
}

/**
 * Per-route edge rules (rate-limit, ban, allow/deny) enforced by the self-hosted
 * OpenResty guard. The DB `route_rule` table is the source of truth; the API
 * serializes this shape and pushes it into OpenResty's `rules` shared dict via
 * the mgmt API, where `rules_guard.lua` enforces it in the access phase — no
 * reload. Lives in @repo/core so @repo/db (storage) and @repo/adapters (runtime)
 * share one definition, like ComposeAdvanced above. Grows per phase (rewrites,
 * upstream/LB weights, …) as a pure shape-widening — no migration (JSONB).
 */
export type RouteRuleSpec = {
  /** Domain-scoped virtual route. Access rules are evaluated independently first. */
  response?: import("./edge-response").EdgeResponse;
  /**
   * Per-client rate limit (fixed 1s window, keyed by client IP). Omit = unlimited.
   * `status` overrides the 429 response code. Runs alongside (does not replace)
   * the per-server nginx `limit_req` ceiling.
   */
  rateLimit?: { rps: number; burst: number; key?: "ip"; status?: number };
  /**
   * Blocklists → block (see `block.status`, default 403). `countries` = ISO
   * 3166-1 alpha-2 (bundled GeoIP). `userAgents` = case-insensitive substrings
   * (plain match, never a regex); `emptyUserAgent` blocks missing/blank UA.
   */
  ban?: {
    ips?: string[];
    cidrs?: string[];
    countries?: string[];
    userAgents?: string[];
    emptyUserAgent?: boolean;
  };
  /**
   * Allow/deny → block on a miss/deny. `allow*` are allow-lists (when non-empty,
   * ONLY matching clients pass); `denyCidrs` blocks. `methods` is an allow-list
   * of HTTP methods (others blocked). Country codes are ISO 3166-1 alpha-2.
   */
  access?: {
    allowCidrs?: string[];
    denyCidrs?: string[];
    allowCountries?: string[];
    methods?: string[];
  };
  /**
   * Hotlink protection: when `allowReferers` is non-empty, only requests whose
   * Referer host is listed pass. `allowEmpty` (default true) lets direct hits
   * (no/blank Referer) through — turn off to require a matching Referer.
   */
  hotlink?: { allowReferers?: string[]; allowEmpty?: boolean };
  /** Response code for access/ban/method/hotlink blocks. Default 403. */
  block?: { status?: number };
};
