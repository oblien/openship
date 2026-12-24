import { DEFAULT_GIT_PROVIDER } from "@repo/core";
import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  bigint,
  jsonb,
  uniqueIndex,
  index,
  foreignKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  RoutingConfig,
  ProjectCompositeRoute,
  ReleaseSource,
  ProjectObjectStorage,
  OpenshipReadiness,
  ClusterWorkloadConfig,
  GitHubDeploymentChecks,
  StackRole,
  ProjectLifecycleOperation,
} from "@repo/core";
import { credential } from "./credential";
import { organization } from "./organization";
import { service } from "./service";
import { servers } from "./servers";
import { computeCluster } from "./compute-cluster";
import { cloudWorkspace } from "./cloud-workspace";

/** Durable promotion receipt. The destination stores this with the imported
 * project, so a retry can prove which import it is completing before cleanup. */
export interface ProjectCloudPromotion {
  id: string;
  target: { apiUrl: string; userId: string; organizationId: string };
  sourceDigest: string;
  imported: Record<string, number> | null;
  /** Local-only admission fence while a confirmed promotion removes its source. */
  cleanupInProgress?: boolean;
}

// ─── Project apps ────────────────────────────────────────────────────────────

/**
 * Parent grouping for deployable project environments.
 *
 * Product language can keep calling this a "Project". The existing `project`
 * table remains the deployable environment instance that owns deployments,
 * domains, env vars, logs, analytics, and runtime settings.
 */
export const projectGroup = pgTable("project_app", {
  id: text("id").primaryKey(), // "app_..."
  /** Org that owns this app — THE access primitive. Creator info lives
   *  in audit_event (event_type='project.create'). */
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),

  /** Display name shared by all environments */
  name: text("name").notNull(),
  /** URL-safe slug shared by the app */
  slug: text("slug").notNull(),

  /** Shared source identity */
  gitProvider: text("git_provider").default(DEFAULT_GIT_PROVIDER),
  gitOwner: text("git_owner"),
  gitRepo: text("git_repo"),
  gitUrl: text("git_url"),
  installationId: integer("installation_id"),

  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ─── Projects ────────────────────────────────────────────────────────────────

/**
 * Deployable project environment. Each row is one isolated runtime target
 * under a project app, e.g. Production on main or Development on develop.
 * It owns deployments, domains, env vars, logs, analytics, and runtime settings.
 */
export const project = pgTable(
  "project",
  {
    id: text("id").primaryKey(), // "proj_..."
    providerImport: jsonb("provider_import").$type<import("@repo/core").ProviderImport>(),
    importCredentialId: text("import_credential_id").generatedAlwaysAs(sql`provider_import->>'credentialId'`),
    cloudflareRelease: jsonb("cloudflare_release").$type<import("@repo/core").CloudflareReleaseDestination>(),
    cloudflareCredentialId: text("cloudflare_credential_id").generatedAlwaysAs(sql`cloudflare_release->>'credentialId'`).references(() => credential.id),
    awsCredentialId: text("aws_credential_id").generatedAlwaysAs(sql`aws_release->>'credentialId'`).references(() => credential.id),
    awsRelease: jsonb("aws_release").$type<import("@repo/core").AwsReleaseDestination>(),
    /** Org that owns this project — THE access primitive. Creator info
     *  lives in audit_event (event_type='project.create'). */
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    groupId: text("app_id")
      .notNull()
      .references(() => projectGroup.id, { onDelete: "cascade" }),

    /** Display name (e.g. "My Next App") */
    name: text("name").notNull(),
    /** URL-safe slug derived from name */
    slug: text("slug").notNull(),

    /* ── Environment identity ─────────────────────────────────────────── */
    /** Display label for this deployable environment */
    environmentName: text("environment_name").notNull().default("Production"),
    /** Stable URL-safe environment key */
    environmentSlug: text("environment_slug").notNull().default("production"),
    /** Environment class */
    environmentType: text("environment_type").notNull().default("production"),

    /* ── App marker ───────────────────────────────────────────────────────── */
    /**
     * True when this project was created from the one-click Apps catalog
     * (Convex, WordPress, webmail, …) rather than as a user code deployment.
     * Purely a classification: it moves the project to the Apps tab and shows a
     * catalog logo/badge — the project internals are unchanged. Distinct from
     * `groupId`, which is the FK to the project_app grouping row.
     */
    isApp: boolean("is_app").notNull().default(false),
    /** Catalog template id this app was installed from (e.g. "convex", "mail-webmail"). */
    appTemplateId: text("app_template_id"),

    /* ── Source ───────────────────────────────────────────────────────────── */
    /** Absolute path on disk for locally-imported projects */
    localPath: text("local_path"),

    /* ── Git source ─────────────────────────────────────────────────────── */
    /**
     * Source discriminator: "github" | "gitlab" | "bitbucket" | "local" | "upload" | "release".
     * (Free-text; canonical set = SOURCE_PROVIDERS in @repo/core.)
     *   - "local"  → folder on a filesystem the API can read (desktop/self-hosted),
     *                path in `localPath`.
     *   - "upload" → source came from a browser folder-upload; no durable origin
     *                (re-upload to redeploy). Can be switched to "github" later via
     *                the repo-link flow, becoming a normal git project.
     *   - "release" → a prebuilt archive or container image (no clone/build).
     *                Redeploys track a VERSION, not a commit. Config lives in
     *                `releaseSource`.
     */
    gitProvider: text("git_provider").default(DEFAULT_GIT_PROVIDER),
    /** Owner/org on the git provider */
    gitOwner: text("git_owner"),
    /** Repo name on the git provider */
    gitRepo: text("git_repo"),
    /** Default branch to deploy from */
    gitBranch: text("git_branch").default("main"),
    /** Full clone URL */
    gitUrl: text("git_url"),
    /** Installation ID for GitHub App access */
    installationId: integer("installation_id"),
    /** Null uses the shared default: deployment and per-service GitHub Checks. */
    githubChecks: jsonb("github_checks").$type<GitHubDeploymentChecks | null>(),
    /** Opt-in pull request environments. A custom base domain uses the server's wildcard DNS/TLS. */
    previewSettings: jsonb("preview_settings").$type<{ enabled: boolean; baseDomain?: string; comments: boolean; protectionHostname?: string } | null>(),
    previewScannedAt: timestamp("preview_scanned_at"),
    /** Internal successful build receipts, keyed by project or service id. */
    buildCacheReceipts: jsonb("build_cache_receipts").$type<Record<string, { targets: string[]; deploymentId: string; completedAt: string; durationMs?: number }> | null>(),
    /**
     * Per-project clone-token override (encrypted via lib/encryption).
     * When set, this is the first credential `resolveCloneToken` returns -
     * highest priority in the chain. Users add this in the project's
     * Resources tab when they want to scope a Fine-Grained PAT or PAT-like
     * credential to just this project.
     */
    cloneTokenEncrypted: text("clone_token_encrypted"),
    /** Timestamp of last update (for UI "last set X ago"). Null if cleared. */
    cloneTokenSetAt: timestamp("clone_token_set_at"),

    /**
     * Release source config (only when gitProvider === "release"). The artifact
     * is either an archive (GitHub asset or checksummed HTTPS tarball) or a
     * versioned registry image. `trackReleases` is reserved for release-webhook
     * auto-deploy. See ReleaseSource in @repo/core.
     */
    releaseSource: jsonb("release_source").$type<ReleaseSource | null>(),

    /* ── Build configuration ────────────────────────────────────────────── */
    /** Detected framework (nextjs, vite, node, static, etc.) */
    framework: text("framework").default("unknown"),
    /** Package manager (npm, yarn, pnpm, bun) */
    packageManager: text("package_manager").default("npm"),
    /** Custom install command override */
    installCommand: text("install_command"),
    runtimeInstallCommand: text("runtime_install_command"),
    /** Custom build command override */
    buildCommand: text("build_command"),
    /** Build output directory */
    outputDirectory: text("output_directory"),
    /** Files/directories needed at runtime (JSON string array, e.g. [".next","node_modules","package.json"]) */
    productionPaths: text("production_paths"),
    /** Root directory within the repo (for monorepos) */
    rootDirectory: text("root_directory"),
    /**
     * Where this project's compose file lives, when it is NOT at the auto-detected
     * root — either the file itself (`deploy/stack.yml`, which is also how a
     * non-standard filename is deployed) or the directory holding it
     * (`deploy/docker-compose`). Set by the user; seeded from `openship.json`'s
     * `composePath` when they haven't set one.
     *
     * Read on every scan AND on every redeploy: the push-triggered compose-drift
     * reconcile re-parses the file from the repo, so without this it would look at
     * the wrong path and silently stop tracking upstream changes. Null = detect
     * the root as usual.
     */
    composePath: text("compose_path"),
    /** Start command for production runtime */
    startCommand: text("start_command"),
    /**
     * Commands run ONCE per deploy, between a successful build and the cutover
     * to the new version — `php artisan migrate --force`, `rails db:migrate`.
     * A non-zero exit fails the deploy, so the previous version
     * keeps serving.
     *
     * A LIST rather than one `&&`-chained string (the shape `startCommand` and
     * `workspacePrepareCommand` take): each entry is logged and attributed
     * separately, and a framework's release set is several independent steps.
     * NULL = no release phase, which is the default for every project and is
     * byte-identical to the behaviour before this column existed. Seeded from
     * `openship.json`'s `releaseCommands`; snapshotted onto each deployment so a
     * redeploy of an old release replays the commands as they were.
     */
    releaseCommands: jsonb("release_commands").$type<string[] | null>(),
    /**
     * Extra processes (queue workers, a scheduler) that run from the same built
     * image as the web app (#935). NULL = web only, which is every existing
     * project, so nothing changes for them; `[]` = explicitly no roles. Stored
     * without the preset-only `when`/`unless` fields. Seeded from
     * `openship.json`'s `roles`; snapshotted onto each deployment.
     */
    roles: jsonb("roles").$type<StackRole[] | null>(),
    /** Docker image for build environment (e.g. node:22, oven/bun:latest) */
    buildImage: text("build_image"),
    /** Explicit runtime version, validated by the selected stack; null preserves its defaults. */
    runtimeVersion: text("runtime_version"),
    /** Optional custom production base image; null resolves the stack default. */
    runtimeImage: text("runtime_image"),
    /** Production mode: host, static, standalone */
    productionMode: text("production_mode").default("host"),
    /** Port the app listens on (inside the container / the bare process). */
    port: integer("port").default(3000),
    /**
     * Pinned LOOPBACK host port the edge proxies to under the `loopback-port`
     * route strategy (docker publishes `127.0.0.1:<hostPort>:<port>`). Stable
     * across redeploys/restarts; null until first allocated. Mirrors
     * `service.hostPort`. Unused by bare (the app owns 127.0.0.1:<port>) and by
     * `container-ip` mode.
     */
    hostPort: integer("host_port"),
    /**
     * How the edge addresses this app's upstream: "auto" (default → loopback
     * host port), "loopback-port", or "container-ip" (advanced, bridge IP).
     * Snapshotted onto each deployment's config, like `runtimeMode`.
     */
    routeStrategy: text("route_strategy").default("auto"),
    /** Whether the project needs a running server (false = static site, deployed via Pages) */
    hasServer: boolean("has_server").notNull().default(true),
    /** Whether the project needs a build step (false = deploy source files directly) */
    hasBuild: boolean("has_build").notNull().default(true),

    /**
     * Shell command run ONCE at the repo root before any per-app build —
     * any preparatory work the workspace needs before sub-app builds can
     * proceed. Common uses: workspace install (`pnpm install -w`), code
     * generation (`pnpm prisma generate`), schema sync, plugin setup.
     * Multiple steps chain with `&&`.
     *
     * Only used when projectType === "monorepo". Optional — leave null for
     * single-app builds or monorepos that need nothing at the workspace
     * level.
     *
     * Distinct from the per-sub-app `installCommand`: this runs ONCE at
     * /workspace before any per-service build; `installCommand` runs per
     * sub-app inside its own root directory.
     */
    workspacePrepareCommand: text("workspace_prepare_command"),

    /* ── Persistent storage ─────────────────────────────────────────────── */
    /**
     * Paths this app's container keeps across deploys. Accepts the same compose
     * syntax as `service.volumes` (`name:/container/path`, host bind mounts, a
     * `:ro` mode) plus the short app form — a bare path relative to the app root
     * (`storage`), which `@repo/core` volumes.ts expands.
     *
     * NULL means "use the stack's declared `persistentPaths`" (so a Laravel app
     * keeps `storage/` with no configuration); an explicit `[]` means the user
     * turned persistence off. Compose services keep declaring their own volumes
     * on `service.volumes` — this is the single-app half of the same idea.
     */
    volumes: jsonb("volumes").$type<string[] | null>(),
    /**
     * Bound object-storage bucket (S3-compatible) — NON-SECRET metadata only:
     * provider, endpoint, region, bucket, path-style, the source app when the
     * bucket came from a MinIO project, and which env keys the binding wrote.
     * The access key + secret live in the project's encrypted env store, which
     * is the one place credentials are kept. Null when nothing is bound.
     */
    objectStorage: jsonb("object_storage").$type<ProjectObjectStorage | null>(),

    /**
     * Deploy-time readiness gate (Openship's own, NOT the Docker HEALTHCHECK
     * directive — that one lives per compose service in `service.advanced`).
     *
     * NULL = off, which is the default for every project: an unconfigured deploy
     * does no post-start waiting at all. Only a project that explicitly opts in
     * here gets a probe that can delay or veto a deploy. Set from the wizard's
     * Health section, seeded by `openship.json`'s `readiness`.
     */
    readiness: jsonb("readiness").$type<OpenshipReadiness | null>(),

    /* ── Resources (VM-native format) ───────────────────────────────────── */
    /** JSON: { cpuCores, memoryMb } */
    resources: jsonb("resources"),
    /** JSON: build-specific resource overrides */
    buildResources: jsonb("build_resources"),
    /** Sleep mode: auto_sleep | always_on */
    sleepMode: text("sleep_mode").default("auto_sleep"),
    /**
     * Runtime isolation mode for this project's deploys: "bare" (direct host
     * process) | "docker" (isolated container). Editable in the Runtime tab and
     * snapshotted onto each deployment's config. Null = resolve the default at
     * deploy time (the prior wizard-only behavior).
     */
    runtimeMode: text("runtime_mode"),
    /** Server-assigned binding for prebuilt uploads. Normal builds never use a shared exporter. */
    staticPublisherKey: text("static_publisher_key"),
    /** Cloud static delivery; frozen per deployment so rollback keeps its hosting mode. */
    cloudStaticHosting: text("cloud_static_hosting")
      .$type<"pages" | "server">()
      .notNull()
      .default("pages"),
    /**
     * Deployment-class axes (see @repo/core deployment-class.ts). These
     * deconflate the legacy `hasServer`/`hasBuild` booleans, which each mixed
     * two independent concerns (issue #538). All three are EXPLICIT OVERRIDES:
     * NULL means "derive from the legacy flags + framework + source", so every
     * pre-existing row keeps classifying exactly as before and no backfill is
     * needed. Snapshotted onto each deployment's config, like `runtimeMode`.
     *
     *  sourceKind   — "git" | "image" | "upload": where code comes from (git
     *                 needs a clone token; the #538-A gate reads this).
     *  buildKind    — "dockerfile" | "buildpack" | "static" | "prebuilt".
     *  workloadType — "web" | "worker" | "static": the third runtime state
     *                 (#538-B). "worker" = a portless long-running container
     *                 (no listening port, no route); reachable only by setting
     *                 this explicitly.
     */
    sourceKind: text("source_kind"),
    buildKind: text("build_kind"),
    workloadType: text("workload_type"),
    /**
     * How many past releases stay restorable. Explicit operator override;
     * NULL inherits the default for this installation.
     * Active and pinned releases are excluded from the count. Resolved in one
     * place: `resolveRollbackWindow` (modules/deployments/release-retention.ts).
     */
    rollbackWindow: integer("rollback_window"),
    /**
     * Legacy automatic window. Kept for database compatibility, but ignored:
     * measured disk capacity must never override the configured retention limit.
     */
    rollbackWindowComputed: integer("rollback_window_computed"),
    /** Mean size of this project's built images in bytes, including shared
     *  layers. Informational, not a total release size. Null = never measured. */
    snapshotSizeBytes: bigint("snapshot_size_bytes", { mode: "number" }),
    /** Last successful image-size measurement. */
    capacityMeasuredAt: timestamp("capacity_measured_at"),
    /**
     * Retention preference for this project's rollback artifacts:
     *
     *   - `"git"`      → don't hold a per-deployment unit; a restore rebuilds
     *     from the target's commit. Cheapest on disk. Default.
     *   - `"snapshot"` → keep past artifacts restorable so a rollback skips
     *     the build entirely.
     *
     * NOTE this is a preference about RETENTION, not a frozen decision about
     * how a given rollback runs: the restore mode is resolved at rollback time
     * from what's actually still on the host (rollback/restore-plan.ts), so
     * flipping this affects existing history too. On Docker an instant restore
     * is available either way — images are retained by the rollback-window keep
     * set regardless of this setting.
     */
    defaultRollbackStrategy: text("default_rollback_strategy").notNull().default("git"),
    /**
     * One-shot "rebuild every service on the next deploy regardless of
     * what changed" flag. Used by the dashboard's force-deploy toggle.
     * The build pipeline reads it, propagates it to
     * `deployment.forceAll`, and clears this flag in the same
     * transaction that creates the deployment. Self-clearing — never
     * leave it true across multiple deploys.
     */
    forceDeployNext: boolean("force_deploy_next").notNull().default(false),
    /**
     * Globs (relative to repo root) for files that, when touched in
     * a monorepo project, force every sub-app to rebuild — packages
     * the apps depend on. Null = no shared-paths force is applied at
     * all (smart per-service deploy only). Explicit `[]` is treated the
     * same as null. Operators must opt-in: in pnpm-workspace layouts
     * `packages/web` is itself a deployable service, so a built-in
     * default of `["packages/", "libs/"]` would force-rebuild
     * everything on every push to a sub-app. Honored only for monorepo
     * projects; ignored on compose / single-app deploys. Project-update
     * validation rejects any prefix that overlaps an existing service's
     * `rootDirectory`.
     */
    monorepoSharedPaths: jsonb("monorepo_shared_paths").$type<string[] | null>(),
    /**
     * Globs (relative to repo root) for files that force a full
     * rebuild project-wide when touched — config / build files where
     * skipping a service would risk silent staleness (e.g.
     * `package.json`, `bun.lockb`, `pnpm-lock.yaml`, `Dockerfile`,
     * `docker-compose.yml`). When null the change detector falls back
     * to a built-in default list. Per-service overrides live on
     * `service.alwaysRebuildGlobs`.
     */
    alwaysRebuildPaths: jsonb("always_rebuild_paths").$type<string[] | null>(),
    /**
     * Routing config parsed from the repo's `vercel.json` (rewrites / redirects
     * / headers / cleanUrls / trailingSlash). Compiled to OpenResty at deploy
     * time (see `compileVercelRouting`) so the single-domain composition and
     * redirects/headers match what the repo declares. Null when the repo has no
     * routing config. Widening the shape needs no migration (jsonb).
     */
    routingConfig: jsonb("routing_config").$type<RoutingConfig | null>(),
    /**
     * Path-fan-out domains: a domain whose paths route to DIFFERENT services
     * (one root at `/` + extra path-prefix locations). Set by a cross-server
     * migration that adopted a multi-upstream vhost (`api.onvo.me` `/` → web,
     * `/v3` → api). Re-emitted from live upstreams on every deploy — the vhost
     * model stores one domain per service, so this is where the extra path→service
     * upstreams live. Null/[] = no fan-out. Widening needs no migration (jsonb).
     */
    compositeRoutes: jsonb("composite_routes").$type<ProjectCompositeRoute[] | null>(),
    /** Billing owner, derived from the managed server by project_server_owner.
     * It is not an independently selectable execution target. */
    workspaceId: text("workspace_id"),

    /**
     * Durable reference to the execution server (local, SSH or managed Cloud). The
     * per-deployment `deployment.meta.serverId` is a volatile snapshot that a
     * fresh/partial redeploy could fail to re-derive, which then let the deploy
     * fall back to "local" and null the project's verified custom-domain ports —
     * the Access-URL-regressed-to-localhost bug. This column is the single
     * durable binding; `resolveSnapshotTarget` reads it first and re-stamps meta.
     *
     * The host connection and managed owner determine its execution transport;
     * read surfaces use resolveProjectDeployTarget. Removing a connected server
     * unbinds its projects. Managed servers cannot be removed while projects
     * belong to them (the ownership trigger and composite FK enforce this).
     */
    serverId: text("server_id").references(() => servers.id, { onDelete: "set null" }),
    /** Kubernetes deployment binding; independent from the Edge/build host. */
    clusterId: text("cluster_id").references(() => computeCluster.id, { onDelete: "restrict" }),
    replicas: integer("replicas").notNull().default(1),
    clusterConfig: jsonb("cluster_config").$type<ClusterWorkloadConfig | null>(),

    /**
     * User-chosen internal DNS alias for a single-app native project. Resolves
     * east-west ALONGSIDE the default `<slug>` alias on the project's
     * `openship-<slug>` network (both point at the container) — it never
     * replaces the default and never changes public exposure (edge stays the
     * sole ingress). Null = no custom alias, default only. Normalized to a
     * DNS-safe label (`normalizeServiceLabel`) before it reaches Docker.
     * Compose services carry the equivalent in `service.advanced.alias`.
     */
    internalAlias: text("internal_alias"),

    /* ── State ──────────────────────────────────────────────────────────── */
    /** Currently active deployment ID */
    activeDeploymentId: text("active_deployment_id"),
    /** GitHub webhook ID registered on the repo */
    webhookId: text("webhook_id"),
    /** Domain hostname used for receiving GitHub webhooks (null = edge relay or none) */
    webhookDomain: text("webhook_domain"),
    /**
     * Per-project GitHub webhook signing secret (encrypted via lib/encryption).
     * Generated fresh when the webhook is registered/rotated; sent to GitHub
     * in the hook config and used by the webhook verifier to HMAC-check
     * inbound deliveries for THIS project. Null on legacy projects that
     * were registered before per-project secrets existed — the verifier
     * falls back to env.GITHUB_WEBHOOK_SECRET for those.
     */
    webhookSecret: text("webhook_secret"),
    /** Whether pushes to the branch trigger auto-deploy */
    autoDeploy: boolean("auto_deploy").notNull().default(false),
    /** Only obsolete automatic builds may be cancelled; activation always finishes. */
    autoDeployCancelBuilds: boolean("auto_deploy_cancel_builds").notNull().default(false),
    /**
     * Collect per-path request counts at the edge ("Top Paths").
     *
     * OPT-IN, and the only analytics dimension that is: measured on the shipped edge
     * image, the path block is 1.72 us of the log handler's ~3.0 us — 57% — and 1.38 us of
     * that is string normalization rather than counter writes. It is also the
     * highest-cardinality dimension (up to 2000 keys per domain per day, against ~200
     * countries) and the largest column in the daily rollup.
     *
     * Everything else is effectively free because the edge is already handling the
     * request; this one is not, so it is a choice rather than a default.
     *
     * Default false applies to EXISTING projects on upgrade too, which is deliberate —
     * nobody opted into paying for this, so nobody keeps paying for it silently.
     */
    collectPaths: boolean("collect_paths").notNull().default(false),
    /** Project display image, managed in project settings. */
    iconUrl: text("icon_url"),
    /** Soft delete */
    deletedAt: timestamp("deleted_at"),
    /**
     * Set when the operator disables the project (containers stopped on purpose),
     * cleared on enable. Recorded because intent is otherwise unknowable from the
     * outside: a stopped container looks identical whether a human stopped it or it
     * crashed, so without this marker the health watch would page about every
     * deliberately-disabled project forever.
     */
    disabledAt: timestamp("disabled_at"),
    /**
     * Set true at the start of the atomic teardown flow so concurrent
     * requests refuse to operate on the row. The teardown either succeeds
     * (row hard-deletes — flag disappears with it) or keeps this admission
     * fence after destructive cleanup starts. The runtime advisory lock owns
     * execution, so a failed/interrupted teardown can always be retried.
     */
    deletionInProgress: boolean("deletion_in_progress").notNull().default(false),
    /** Set after workers quiesce, before destruction. Retained through cleanup retries. */
    lifecycleOperation: jsonb("lifecycle_operation").$type<ProjectLifecycleOperation | null>(),
    /** Internal transfer journal; never accepted as a project setting. */
    cloudPromotion: jsonb("cloud_promotion").$type<ProjectCloudPromotion | null>(),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("project_replicas_bounds", sql`${table.replicas} BETWEEN 1 AND 100`),
    uniqueIndex("uq_project_static_publisher_active").on(table.organizationId)
      .where(sql`${table.staticPublisherKey} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    uniqueIndex("project_owner_unique").on(table.id, table.organizationId),
    uniqueIndex("uq_project_provider_import").on(table.organizationId, sql`(${table.providerImport}->>'identity')`)
      .where(sql`${table.providerImport} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    foreignKey({ columns: [table.organizationId, table.importCredentialId], foreignColumns: [credential.organizationId, credential.id], name: "project_import_owner_fk" }).onDelete("restrict"),
    check("project_import_target_check", sql`${table.providerImport} IS NULL OR (${table.importCredentialId} IS NOT NULL AND ${table.providerImport}->>'identity' IS NOT NULL AND ${table.awsRelease} IS NULL AND ${table.cloudflareRelease} IS NULL AND ${table.serverId} IS NULL AND ${table.workspaceId} IS NULL AND ${table.clusterId} IS NULL AND ${table.activeDeploymentId} IS NULL AND NOT ${table.autoDeploy})`),
    check("project_cloudflare_target_check", sql`${table.cloudflareRelease} IS NULL OR (${table.cloudflareCredentialId} IS NOT NULL AND ${table.awsRelease} IS NULL AND ${table.serverId} IS NULL AND ${table.workspaceId} IS NULL AND ${table.clusterId} IS NULL)`),
    check("project_aws_target_check", sql`${table.awsRelease} IS NULL OR (${table.awsCredentialId} IS NOT NULL AND ${table.serverId} IS NULL AND ${table.workspaceId} IS NULL AND ${table.clusterId} IS NULL)`),
    check("project_workspace_target_check", sql`${table.workspaceId} IS NULL OR (${table.serverId} IS NOT NULL AND ${table.clusterId} IS NULL)`),
    foreignKey({ columns: [table.workspaceId, table.organizationId], foreignColumns: [cloudWorkspace.id, cloudWorkspace.organizationId], name: "project_workspace_owner_fk" }).onDelete("restrict"),
    foreignKey({ columns: [table.serverId, table.workspaceId, table.organizationId], foreignColumns: [servers.id, servers.workspaceId, servers.organizationId], name: "project_server_workspace_fk" }).onDelete("restrict"),
    index("project_workspace_idx").on(table.workspaceId),
    index("project_cluster_idx").on(table.clusterId).where(sql`${table.clusterId} IS NOT NULL`),
    uniqueIndex("uq_project_app_environment_slug_active")
      .on(table.groupId, table.environmentSlug)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

// ─── Environment variables ───────────────────────────────────────────────────

/**
 * Per-project environment variables.
 * Values are encrypted at rest (application-level encryption).
 * Each var can be scoped to specific environments.
 */
export const envVar = pgTable(
  "env_var",
  {
    id: text("id").primaryKey(), // "env_..."
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    /** Service ID for service-scoped env vars (null = project-level / all services) */
    serviceId: text("service_id").references(() => service.id, { onDelete: "cascade" }),

    /** Variable key (e.g. "DATABASE_URL") */
    key: text("key").notNull(),
    /** Encrypted value */
    value: text("value").notNull(),
    phase: text("phase").$type<import("@repo/core").EnvPhase>().notNull().default("both"),
    externalSecret: jsonb("external_secret").$type<import("@repo/core").ExternalSecretRef>(),
    /** Environments where this var is active */
    environment: text("environment").notNull().default("production"), // production | preview | development

    /** Preview-only: don't include in production builds */
    isSecret: boolean("is_secret").notNull().default(false),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("env_var_phase_check", sql`${t.phase} IN ('both', 'build', 'runtime')`),
    // Env resolution runs on every build — covers project + service +
    // environment filtering used by buildPipelineEnv.
    index("idx_env_var_project_env_service").on(t.projectId, t.environment, t.serviceId),
    // Backup / restore reads all vars for a project.
    index("idx_env_var_project").on(t.projectId),
  ],
);
