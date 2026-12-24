import type { RoleContainerRef } from "@repo/core";
import {
  pgTable,
  text,
  timestamp,
  integer,
  index,
  jsonb,
  boolean,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { project } from "./project";
import { organization } from "./organization";

// ─── Deployments ─────────────────────────────────────────────────────────────

/**
 * Deployment records. Each deployment represents a single build → deploy cycle.
 * Many deployments belong to one project. Only one is "active" at a time.
 */
export const deployment = pgTable(
  "deployment",
  {
    id: text("id").primaryKey(), // "dep_..."
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    /** Org that owns this deployment — THE access primitive. Actor info
     *  (who triggered the deploy) flows through audit_event. */
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),

    /* ── Git snapshot ───────────────────────────────────────────────────── */
    branch: text("branch").notNull(),
    commitSha: text("commit_sha"),
    commitMessage: text("commit_message"),
    /**
     * The previous successful-deploy commit_sha on this branch at the
     * moment this deployment was created. Captured up-front so the
     * git-strategy rollback path can `git checkout <sha>` even if a
     * later deploy has clobbered the working tree, and so the change
     * detector has a stable "diff from where" anchor when the webhook
     * payload's `before` is missing or unreliable (force-push, missing
     * compare data).
     */
    commitShaBefore: text("commit_sha_before"),
    /**
     * What triggered this deployment.
     *
     * Values: `manual | webhook | redeploy | rollback`. Free-text column
     * (no DB check constraint) — keep new values lowercase + hyphenated.
     */
    trigger: text("trigger").notNull().default("manual"),
    /** Internal CI admission receipt; an uncertain retry cannot create another release. */
    actionRequestId: text("action_request_id"),

    /* ── Build details ──────────────────────────────────────────────────── */
    /** Environment: production | preview */
    environment: text("environment").notNull().default("production"),
    /** Detected or configured framework */
    framework: text("framework"),
    /**
     * Build status.
     *
     * Values: `queued | building | deploying | ready | failed | cancelled |
     * partial_failure | action_required | rejected | no_changes` (plus
     * `reconciling`, written by onReconciling).
     * `rejected` is terminal: the operator declined a finished (ready /
     * partial_failure) deploy; its runtime is torn down but the row + logs are
     * kept for history (see rejectDeployment).
     * `partial_failure` is a terminal success-with-asterisk used by the
     * smart per-service deploy path when one or more services failed
     * but the rest came up ready — the dashboard treats it as deployed.
     * `action_required` is a FAILED deploy whose cause is classified and
     * resolvable — today only `PORT_IN_USE` (see isBlockingErrorCode). Nothing
     * deployed and the artifact is gone, exactly as for `failed`; the distinction
     * is that we can name the blocker and offer a way forward, so the project
     * reads "Action Required" instead of a dead end. Like `partial_failure` it is
     * a DB-ONLY status: the SSE session still reports `failed`, so the build
     * stream closes normally.
     * `no_changes` is a terminal SUCCESS that shipped nothing: a compose redeploy
     * carried every service forward, so it owns no container and no image and is
     * deliberately NOT promoted to the active release (see onNoChanges). DB-only
     * too — the SSE session reports `ready`.
     * Free-text column (no DB check constraint) so callers can extend
     * without a migration; keep values lowercase + snake_case.
     *
     * Adding a value? `deployment-status.test.ts` enumerates the guard lists that
     * must learn about it — a new status that misses one hangs a poll or renders
     * as "Pending".
     */
    status: text("status").notNull().default("queued"),
    /** Image/snapshot reference produced by build */
    imageRef: text("image_ref"),
    /** Build duration in milliseconds */
    buildDurationMs: integer("build_duration_ms"),
    /**
     * Monotonic per-project deployment number (v1, v2, …) for human-friendly
     * history + the rollback UI. Assigned at create as MAX(version)+1 for the
     * project; the one-in-flight-per-project unique index serializes creates so
     * concurrent webhook races can't collide. Nullable for legacy rows created
     * before this column existed.
     */
    version: integer("version"),
    /**
     * Deployed release version for a release/dist-source project (semver, no
     * leading "v"). The queryable drift anchor: the "new version available"
     * banner compares this on the ACTIVE deployment against the latest advertised
     * release. Null for commit/upload/local deploys. Assigned at CREATE from the
     * resolved snapshot — like `commit_sha` (deploy identity), NOT like the human
     * `version` counter — so it's queryable while the build is still in flight
     * (in-flight new-version suppression + release-webhook dedupe).
     */
    releaseVersion: text("release_version"),

    /* ── Container details ──────────────────────────────────────────────── */
    /** Adapter container ID (for stop/start/destroy) */
    containerId: text("container_id"),
    /**
     * Which container runs which role replica for this deployment (#935). NULL
     * when the deployment has no roles. Written and read by the deploy fan-out,
     * teardown and pause/resume; `containerId` above stays the web container.
     */
    roleContainers: jsonb("role_containers").$type<
      RoleContainerRef[] | null
    >(),
    /** Durable runtime handover journal, separate from immutable config metadata. */
    roleHandover: jsonb("role_handover").$type<Record<string, unknown> | null>(),
    /** External URL where deployment is reachable */
    url: text("url"),

    /* ── Metadata ───────────────────────────────────────────────────────── */
    /** JSON: snapshot of build config used for this deployment */
    meta: jsonb("meta"),
    /** JSON: encrypted environment variables snapshot for this deployment */
    envVars: jsonb("env_vars"),
    externalSecretPins: jsonb("external_secret_pins").$type<import("@repo/core").ExternalSecretPin[]>(),
    /** Error message if failed */
    errorMessage: text("error_message"),
    /**
     * Machine-readable failure cause — the `DeployError.code` (e.g. `PORT_IN_USE`,
     * `GITHUB_TOKEN_REQUIRED`). Free text, like `status`, because codes are raised
     * across packages/adapters and must be extendable without a migration.
     *
     * This is what makes a failure actionable AFTER the fact. It used to live only
     * on the in-memory SSE session, so it vanished on eviction/restart and the
     * durable row carried nothing but prose — see migration 0080.
     */
    errorCode: text("error_code"),
    /**
     * The `DeployError.details` bag verbatim — for `PORT_IN_USE`, whatever
     * `portOccupantDetails` builds: `{ port, pid, command, rawCommand, systemdUnit,
     * systemdDescription, deploymentId, isManagedDeployment, containerId,
     * containerName, containerImage, ownerProjectId, serviceName, dockerPublished,
     * ambiguousOwners, stopTarget }`. Process/port metadata only; never secrets.
     *
     * Two load-bearing keys. `isManagedDeployment` separates "a stale Openship
     * deployment is holding the port, safe to free" from "something else on this box
     * owns it, ask a human" — and stays THREE-valued, `undefined` meaning ownership was
     * never established. `stopTarget` says what a redeploy would actually offer to stop;
     * `"none"` means it will offer nothing, so copy must not promise a Free Port button.
     */
    errorDetails: jsonb("error_details"),

    /* ── Smart per-service deploy snapshot ──────────────────────────────── */
    /**
     * Union of file paths changed between `commitShaBefore` and
     * `commitSha`, as reported by the webhook (or the local git diff
     * fallback). `null` for non-webhook deploys where path-based change
     * detection doesn't apply (manual, redeploy, rollback). The change
     * detector reads this to decide which services to rebuild vs skip.
     *
     * Stored as `string[]`. May be truncated — see `changedPathsTruncated`.
     */
    changedPaths: jsonb("changed_paths").$type<string[] | null>(),
    /**
     * True when GitHub's commit-compare API capped the changed-files
     * array (300-file limit) and `changedPaths` is therefore a partial
     * list. The change detector treats this case as "rebuild everything"
     * because it cannot prove a service was untouched.
     */
    changedPathsTruncated: boolean("changed_paths_truncated").notNull().default(false),
    /**
     * True if this deployment intentionally rebuilt every service
     * regardless of whether files in their root changed. Set when:
     * `[force]` / `[force-deploy]` / `[redeploy-all]` appears in the
     * commit message, the dashboard's force-deploy toggle was active,
     * a config file at the repo root was touched, or this is a manual
     * "Deploy" trigger without a per-service target.
     */
    forceAll: boolean("force_all").notNull().default(false),
    /**
     * The project's retention preference at the time this deployment was
     * created (`project.defaultRollbackStrategy`) — HISTORICAL RECORD ONLY.
     *
     * Nothing branches on it: how a rollback to this deployment actually runs
     * is resolved at rollback time from what is still on the host — instant
     * from the retained artifact, or a rebuild from `commitSha` — see
     * modules/deployments/rollback/restore-plan.ts. Freezing the decision here
     * was what made "flip the toggle to instant" fail to apply to any release
     * that already existed.
     */
    rollbackStrategy: text("rollback_strategy").notNull().default("snapshot"),

    /* ── Rollback / retention ───────────────────────────────────────────── */
    /**
     * Set by the rollback orchestrator on every successful deploy: "this
     * deployment's artifact is retained, so restoring it can skip the build".
     * Nulled when retention purges the artifact — a rollback then degrades to
     * a rebuild from `commitSha` rather than becoming unavailable. Only the
     * orchestrator writes this column.
     */
    artifactRetainedAt: timestamp("artifact_retained_at"),
    /**
     * User-tagged "keep this version restorable indefinitely". Pinned
     * deployments are exempt from the orchestrator's retention prune
     * (project.rollbackWindow) and don't consume its budget. Capped per
     * project by MAX_PINNED_PER_PROJECT in the orchestrator, to bound disk.
     */
    pinned: boolean("pinned").notNull().default(false),

    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("deployment_action_request_unique").on(t.actionRequestId),
    // At most ONE in-flight deployment per project. The race-prone
    // pattern (SELECT-then-INSERT inside checkNoActiveBuild +
    // createQueuedDeployment) is replaced by relying on this constraint:
    // concurrent webhook deliveries both try the INSERT, only one wins,
    // the other's unique-violation is caught by the caller and reported
    // as "another build already in progress."
    uniqueIndex("uq_deployment_one_active_per_project")
      .on(t.projectId)
      .where(sql`status IN ('queued', 'building', 'deploying')`),
    // Org scoping for the build-minute sum (which joins build_session → deployment
    // and filters here) and for org-wide deployment listings. See migration 0107.
    index("deployment_registry_digest").on(sql`split_part(${t.imageRef}, '@', 2)`).where(sql`strpos(${t.imageRef}, '@') > 0`),
    index("idx_deployment_org").on(t.organizationId),
    index("idx_deployment_role_handover_pending")
      .on(t.projectId)
      .where(
        sql`${t.roleHandover} IS NOT NULL AND coalesce(${t.roleHandover}->>'phase', '') <> 'complete'`,
      ),
  ],
);

/** One-time backlog of expired releases from before registry images were collected. */
export const deploymentRegistryCleanup = pgTable("deployment_registry_cleanup", {
  deploymentId: text("deployment_id").primaryKey().references(() => deployment.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => project.id, { onDelete: "cascade" }),
  nextCheck: timestamp("next_check").notNull().defaultNow(),
}, t => [index("deployment_registry_cleanup_due").on(t.projectId, t.nextCheck)]);

// ─── Build sessions ──────────────────────────────────────────────────────────

/**
 * Build session tracking - used for SSE log streaming.
 * A build session maps 1:1 with a deployment during the build phase.
 * Logs are stored here for replay after the session ends.
 */
export const buildSession = pgTable(
  "build_session",
  {
    id: text("id").primaryKey(), // "bld_..."
    deploymentId: text("deployment_id")
      .notNull()
      .references(() => deployment.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),

    /** Build session status */
    status: text("status").notNull().default("queued"),
    /** JSON array of log entries for replay */
    logs: jsonb("logs"),
    /** Build duration in milliseconds */
    durationMs: integer("duration_ms"),

    /** True only when kickoff holds the cross-process execution fence through
     * completion. Legacy workers remain untracked during rolling upgrades. */
    executionFenced: boolean("execution_fenced").notNull().default(false),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // The build-minute allowance windows on started_at and joins to deployment by
    // organization; the plan gate runs that query on every deploy, so both sides of
    // the join need covering (see migration 0107).
    index("idx_build_session_recoverable_execution")
      .on(t.id)
      .where(sql`${t.executionFenced} AND ${t.startedAt} IS NOT NULL AND ${t.finishedAt} IS NULL`),
    index("idx_build_session_started_at").on(t.startedAt),
    index("idx_build_session_live_project_deployment")
      .on(t.projectId, t.deploymentId)
      .where(sql`${t.startedAt} IS NOT NULL AND ${t.finishedAt} IS NULL`),
  ],
);
