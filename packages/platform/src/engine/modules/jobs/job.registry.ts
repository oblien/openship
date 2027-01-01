/**
 * System job registry — the code side of the generic job schedule.
 *
 * Each entry declares a built-in task's key, label, default cron, action
 * (`run`), and optional platform gate (`available`). The `job` table seeds one
 * row per entry; reconcileJobs resolves a row's action back to its `run` here
 * by `key` (system-job actions are code, not stored).
 *
 * Adding a system job = add an entry here. Its schedule row is auto-seeded on
 * next boot and becomes observable + operator-tunable via the Jobs module.
 *
 * Keys match the historical runner jobIds so job_run history and any persisted
 * BullMQ repeatables carry over. Billing-anniversary stays outside this registry
 * (CLOUD_MODE-only, not a self-hosted concern).
 */

import { repos } from "@repo/db";
import { env } from "../../config/env";
import { platform } from "@repo/platform/engine/lib/platform-config";
import { renewExpiringCerts } from "@repo/platform/engine/lib/ssl-scheduler";
import { runOrphanSweep } from "@repo/platform/engine/modules/projects/orphan-gc-schedule";
import { runRetentionSweep } from "@repo/platform/engine/modules/backups/retention-prune";
import { runBackupStaleSweep } from "@repo/platform/engine/modules/backups/backup-stale-sweep";
import { pruneAuditEvents } from "@repo/platform/engine/modules/audit/audit-prune";
import { runReconcileSweep } from "@repo/platform/engine/modules/deployments/reconcile-schedule";
import { runImageGcSweep } from "@repo/platform/engine/modules/deployments/image-gc";
import { verifyPendingDomains } from "@repo/platform/engine/modules/domains/domain.service";
import { runEdgeVerifySweep } from "@repo/platform/engine/modules/domains/edge-verify-schedule";
import { scanInstanceUpdates } from "@repo/platform/engine/modules/updates/updates.service";
import { scanInstanceModules } from "@repo/platform/engine/modules/system/server-modules.service";
import { scanInstanceContainers } from "@repo/platform/engine/modules/system/server-containers.service";
import { runHealthWatch, pruneResolvedIncidents } from "@repo/platform/engine/modules/monitoring/health-watch";
import { fleetPoll } from "../monitoring/poll-lifecycle";
import { HEALTH_WATCH_JOB } from "../monitoring/health-watch-policy";
import { runUsageSampleSweep } from "@repo/platform/engine/modules/monitoring/usage-sampler";
import { runServerUsageSampleSweep } from "@repo/platform/engine/modules/monitoring/server-usage-sampler";
import { runAnalyticsScrapeSweep } from "@repo/platform/engine/modules/system/analytics-scraper";
import { runDueOnceJobs } from "@repo/platform/engine/modules/jobs/job-command";
import { runBuildCacheGcSweep } from "@repo/platform/engine/modules/deployments/build-cache-gc";
import type { JobSummary } from "@repo/platform/engine/lib/system-jobs";

export interface SystemJobDef {
  key: string;
  label: string;
  defaultCron: string;
  run: () => Promise<JobSummary>;
  /** Platform gate — when false the job isn't seeded/scheduled here (e.g. SSL
   *  renewal only on self-hosted certbot installs). Defaults available. */
  available?: () => boolean;
  /** Initial preference only; boot reconciliation preserves operator changes. */
  defaultEnabled?: () => boolean;
  /** Release resources held between ticks when this job is unscheduled. */
  onDisabled?: () => Promise<void>;
}

const WEBHOOK_EVENT_RETENTION_DAYS = 30;
const JOB_RUN_RETENTION_DAYS = 30;
/**
 * Traffic analytics. Two horizons because the two tables differ by three orders of
 * magnitude in row cost: `server_analytics` is one row per domain per MINUTE
 * (~525k rows/domain/year) and only feeds the live chart, while
 * `server_analytics_geo` is one row per domain per DAY and is the long-term
 * history behind the country map. Nothing pruned either before, so both grew
 * without bound for the life of the install.
 */
const ANALYTICS_BUCKET_RETENTION_DAYS = 90;
const ANALYTICS_ROLLUP_RETENTION_DAYS = 400;
/**
 * Resource usage samples. The DENSEST of the three — one row per service per 5-minute
 * bucket is ~288/day/service, against 1440/day/domain for traffic but spread over far
 * more series on a busy install. Shortest horizon of the three for that reason.
 */
const RESOURCE_USAGE_RETENTION_DAYS = 30;

export const SYSTEM_JOB_DEFS: SystemJobDef[] = [
  { key: "assistant:automations", label: "Assistant automations", defaultCron: "*/15 * * * * *",
    run: async () => (await import("../assistant/automation-events")).runAssistantAutomationSweep() },
  { key: "github:pr-previews", label: "Pull request preview environments", defaultCron: "*/30 * * * * *",
    run: async () => { await (await import("../projects/pull-request-previews")).runPullRequestPreviewsSweep(); return { checked: true }; } },
  {
    key: "github:deployment-checks",
    label: "GitHub deployment Checks",
    defaultCron: "*/10 * * * * *",
    run: async () => (await import("../deployments/deployment-checks")).runDeploymentChecksSweep(),
  },
  {
    key: "compute:recovery", label: "Compute destination operations", defaultCron: "*/10 * * * * *",
    run: async () => (await import("../compute/destinations")).runComputeRecovery(),
  },
  {
    key: "cloud:workspace-recovery",
    label: "Cloud workspace operations",
    defaultCron: "* * * * *",
    available: () => true,
    run: async () => (await import("../cloud-workspaces/cloud-workspace.service")).runCloudWorkspaceRecovery(),
  },
  {
    key: "ssl:renew",
    label: "SSL certificate renewal",
    defaultCron: "17 3 * * *",
    // Desktop resolves each certificate's remote serving host, just like self-hosted.
    // Managed Cloud edges are excluded by the certificate resolver; customer
    // servers use this same renewal job when their control plane is hosted.
    available: () => true,
    run: async () => {
      const r = await renewExpiringCerts();
      return { renewed: r.renewed, failed: r.failed, total: r.total };
    },
  },
  {
    key: "projects:orphan-gc",
    label: "Orphaned resource cleanup",
    // Avoid the resource sampler's :41 slot without reducing cleanup frequency.
    defaultCron: "49 * * * *",
    run: async () => runOrphanSweep(),
  },
  {
    key: "images:gc",
    label: "Deployment artifact cleanup",
    // Retry retention on every runtime, including Cloud Docker workspaces and
    // durable cloud units. Old badges/files need reconciliation too.
    defaultCron: "23 4 * * *",
    run: async () => {
      const r = await runImageGcSweep();
      return {
        scanned: r.projectsScanned,
        releasesPurged: r.releasesPurged,
        removed: r.imagesRemoved,
        bytesReclaimed: r.bytesReclaimed,
        skipped: r.skippedInUse,
        failed: r.errors,
      };
    },
  },
  {
    key: "permissions:pending-grant-prune",
    label: "Pending grant prune",
    defaultCron: "33 3 * * *",
    run: async () => ({ deleted: await repos.invitationPendingGrant.sweepDeadInvitations() }),
  },
  {
    key: "retention-prune-daily",
    label: "Backup retention prune",
    // Retain the persisted job key. Successful backups prune immediately;
    // this hourly fallback retries storage failures, off the SSL/audit slot.
    // Existing operator schedules remain authoritative.
    defaultCron: "29 * * * *",
    run: async () => runRetentionSweep(),
  },
  {
    key: "backups:stale-run-sweep",
    label: "Backup in-flight stale reconciliation",
    // Every five minutes — short enough to unblock queued siblings when an
    // uploading run wedged without an API restart (#516).
    defaultCron: "*/5 * * * *",
    run: async () => runBackupStaleSweep(),
  },
  {
    key: "audit:retention-prune",
    label: "Audit log prune",
    // Separate this database sweep from certificate renewal at 03:17.
    defaultCron: "7 4 * * *",
    run: async () => pruneAuditEvents(),
  },
  {
    key: "github:webhook-event-prune",
    label: "GitHub webhook event prune",
    defaultCron: "47 3 * * *",
    run: async () => {
      const cutoff = new Date(Date.now() - WEBHOOK_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
      const deleted = await repos.webhookDelivery.pruneOlderThan(cutoff);
      return { deleted };
    },
  },
  {
    key: "analytics:scrape",
    label: "Traffic analytics collection",
    // Every ~30 min, off the :00/:30 marks. The ceiling is the edge's shared-dict
    // TTL — 24h for minute buckets, 48h for the daily rollup — because anything
    // still in RAM when its key expires is gone for good. Well inside that: a
    // missed tick or a box down for a few hours costs nothing, and the same shape
    // of work (one connect per server) already runs every MINUTE for
    // services:health-watch, so this is not a new cost profile.
    //
    // Only a seed — the job row is authoritative once created, so an operator with
    // many servers can stretch it from the Jobs UI without a code change.
    defaultCron: "13,43 * * * *",
    // The collector excludes provider VMs and the SaaS control-plane host.
    available: () => true,
    run: async () => runAnalyticsScrapeSweep(),
  },
  {
    key: "resources:sample",
    label: "Resource usage sampling",
    // :01, :06, :11 … — every 5 minutes, off the :00/:30 marks every other install
    // also fires on. The cadence IS the chart's resolution: unlike traffic, which the
    // edge counts for free, each sample is an active `docker stats` costing the daemon
    // roughly a second, so sampling faster buys detail at a real and growing price.
    // Only a seed — the job row wins afterwards, so a large estate can stretch it.
    defaultCron: "1-59/5 * * * *",
    // Docker and bare projects on connected and managed servers use the same
    // historical sampler. Desktop has no continuously running control plane.
    available: () => platform().target !== "desktop",
    run: fleetPoll(() => runUsageSampleSweep()),
  },
  {
    key: "servers:usage-sample",
    label: "Server usage sampling",
    // Two minutes behind resources:sample so the two sweeps do not open their SSH
    // sessions to the same server in the same second. Same 5-minute bucket either way.
    defaultCron: "3-59/5 * * * *",
    available: () => platform().target !== "desktop",
    run: fleetPoll(() => runServerUsageSampleSweep()),
  },
  {
    key: "analytics:retention-prune",
    label: "Traffic analytics prune",
    defaultCron: "23 4 * * *",
    // Only the self-hosted control plane scrapes OpenResty into these tables; on
    // the SaaS, traffic analytics live at Oblien's edge and are read through, never
    // persisted here, so there is nothing local to prune.
    available: () => platform().target !== "cloud",
    run: async () => {
      const day = 24 * 60 * 60 * 1000;
      const buckets = await repos.analytics.pruneBuckets(
        Math.floor((Date.now() - ANALYTICS_BUCKET_RETENTION_DAYS * day) / 60_000),
      );
      const rollups = await repos.analytics.pruneGeo(
        new Date(Date.now() - ANALYTICS_ROLLUP_RETENTION_DAYS * day)
          .toISOString()
          .slice(0, 10)
          .replace(/-/g, ""),
      );
      return { buckets, rollups };
    },
  },
  {
    key: "resources:retention-prune",
    label: "Resource usage prune",
    defaultCron: "29 4 * * *",
    // Matches resources:sample's gate, NOT analytics:retention-prune's. Collection
    // and pruning must be available in the same places or the difference is a leak:
    // Cloud runtime samples are stored here even though its edge traffic is not.
    available: () => platform().target !== "desktop",
    run: async () => {
      const cutoffMinute = Math.floor(
        (Date.now() - RESOURCE_USAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000) / 60_000,
      );
      return {
        deleted: await repos.resourceUsage.pruneOlderThan(cutoffMinute),
        serverSamples: await repos.serverUsage.pruneOlderThan(cutoffMinute),
      };
    },
  },
  {
    key: "migrations:recover",
    label: "Migration recovery",
    defaultCron: "* * * * *",
    run: async () => {
      const { migrationOrchestrator } = await import("../migration/migration.orchestrator");
      await migrationOrchestrator.recoverInterruptedMigrations();
      return {};
    },
  },
  {
    key: "deployments:cloud-build-queue",
    label: "Cloud build queue",
    available: () => env.CLOUD_MODE,
    defaultCron: "* * * * *",
    run: async () => {
      const { drainCloudBuildQueue } = await import("../deployments/cloud-build-queue");
      return drainCloudBuildQueue();
    },
  },
  {
    key: "deployments:cloud-build-recovery",
    label: "Deployment worker recovery",
    defaultCron: "* * * * *",
    run: async () => {
      if (!env.CLOUD_MODE) {
        const { recoverUnfinishedDeploymentExecutions } = await import("../deployments/deployment-recovery");
        // Provider watchers run asynchronously under their execution locks.
        await recoverUnfinishedDeploymentExecutions("managed");
        return {};
      }
      // Command recovery on an unreachable server must not delay normal queue
      // dispatch on unrelated servers. It has its own independently scheduled job.
      const { recoverCloudBuildQueue } = await import("../deployments/cloud-build-queue");
      return recoverCloudBuildQueue();
    },
  },
  {
    key: "deployments:reconcile",
    label: "Deployment reconcile",
    defaultCron: "*/10 * * * *",
    run: async () => runReconcileSweep(),
  },
  {
    key: "domains:verify-pending",
    label: "Domain DNS verification",
    // TWO phases, one sweep: (1) re-check pending custom domains and flip them to
    // verified once DNS propagates, (2) finish TLS for domains that verified but
    // whose first issuance failed — those sat in `provisioning` forever, needing a
    // manual Verify + Redeploy (#289), because the verify sweep only selects
    // unverified rows and the renewal sweep only selects certs that already exist.
    // Off the :00/:30 marks. This also runs in Desktop: the local API resolves
    // each project's active deployment and performs verification/cert work on
    // that remote server over its stored SSH connection.
    defaultCron: "*/13 * * * *",
    run: async () => {
      // Both destinations share one scheduled retry and the same Jobs controls.
      // Interactive setup starts immediately. Only recover expired hosted leases here.
      const { recoverHostingDomainVerifications } = await import("../projects/hosting-domain-verification");
      const [r, hosted] = await Promise.all([verifyPendingDomains(), recoverHostingDomainVerifications()]);
      return {
        verified: r.verified,
        failed: r.failed,
        pending: r.stillPending,
        total: r.total,
        sslIssued: r.sslIssued ?? 0,
        sslRetrying: r.sslRetrying ?? 0,
        ...(hosted.checked && { hosted: hosted.checked }),
      };
    },
  },
  {
    key: "domains:check-https",
    label: "Cloud HTTPS health",
    defaultCron: "2-59/5 * * * *",
    run: async () => {
      const { checkCloudDomainHttps } = await import("../domains/cloud-ssl-health");
      return checkCloudDomainHttps();
    },
  },
  {
    key: "edge:target-verify",
    label: "Free-domain target verification",
    // Openship Cloud proves target control ONCE and re-probes the SAME token before
    // the 90-day expiry, so the standing job is to still be answering then. Deploys
    // re-assert the token already; this covers the box that deploys nothing for three
    // months and loses its host state dir in between — the failure that otherwise
    // surfaces as a free domain dying ~83 days after a green deploy, with nothing
    // anywhere saying why. Daily is ample against a 7-day renewal window. Cloud
    // routes its own workloads through Oblien's edge and has no target to prove.
    defaultCron: "43 5 * * *",
    available: () => platform().target !== "cloud",
    run: async () => {
      const r = await runEdgeVerifySweep();
      return {
        targets: r.targets,
        serving: r.serving,
        notServing: r.notServing,
        renewingSoon: r.renewingSoon,
        reverified: r.reverified,
        failed: r.failed,
      };
    },
  },
  {
    key: "security:advisories",
    label: "Security advisories",
    defaultCron: "*/5 * * * *",
    run: async () => (await import("../updates/security.service")).scanSecurityAdvisories(),
  },
  {
    key: "updates:scan",
    label: "Update scan",
    // Warms the one channel for "is anything out of date?" — polls what each
    // app/project/self-app/webmail's SOURCE currently offers and caches it in
    // update_status, so the home Updates block, Apps tab and issues feed read a
    // table instead of hitting registries/GitHub per page load. Off-peak, off the
    // :00/:30 marks; not on desktop.
    //
    // NOT the only writer, and nothing depends on it having run: those reads are
    // read-through and poll whatever the cache can't answer (which is also why
    // updates work on desktop, where this job doesn't exist).
    //
    // No "behind" count here on purpose: whether a project is behind depends on
    // what's deployed right now, which is compared at read time — the scan only
    // refreshes the upstream side.
    defaultCron: "19 */6 * * *",
    available: () => platform().target !== "desktop",
    run: async () => {
      const r = await scanInstanceUpdates();
      return { scanned: r.scanned, supported: r.supported };
    },
  },
  {
    key: "modules:scan",
    label: "Native-module update scan",
    // Detect drift for server-installed infra (OpenResty, …) against the signed
    // catalog and cache it in server_module_status so the Components tab renders
    // "vX → vY, Update" without re-probing. Detection only — never auto-applies
    // (auto/consent apply is explicit). Off-peak, self-hosted only.
    defaultCron: "37 */6 * * *",
    available: () => platform().target === "selfhosted",
    run: async () => {
      const r = await scanInstanceModules();
      return { servers: r.servers, behind: r.behind };
    },
  },
  {
    key: "infra:scan",
    label: "Managed-container update scan",
    // The container sibling of modules:scan. Detect edge/mail image drift on
    // every connected server (running tag != the tag this control plane pins to
    // APP_VERSION) and cache it in server_container_status. When the instance
    // opted into autoUpdateInfra, the same pass ALSO swaps behind containers —
    // otherwise detection only, surfaced as an advisory. Desktop + self-hosted
    // (both self-update their control plane and manage remote boxes), never
    // cloud. Off-peak, off the :00/:30 marks.
    defaultCron: "43 */6 * * *",
    available: () => platform().target !== "cloud",
    run: async () => {
      const r = await scanInstanceContainers();
      return { servers: r.servers, behind: r.behind, updated: r.updated };
    },
  },
  {
    key: "mail:inbound-watch",
    label: "Notification rules",
    // Reads each armed collector folder, matches captured mail against the operator's
    // inbound rules, emits notifications, and DELETES what it handled — the deletion is
    // both the cursor and the prune that keeps a second full copy of every watched
    // message from accumulating under /var/vmail (a bind mount with no quota of its own).
    //
    // Every minute: this is the feature's latency, and a rule that says "tell me when
    // support@ gets mail" is not useful at a six-hour cadence. A server with no rules
    // costs one indexed query and no SSH at all. Self-hosted + desktop only — the mail
    // module does not exist in the cloud runtime.
    defaultCron: "* * * * *",
    available: () => platform().target !== "cloud",
    run: async () => {
      const { runInboundWatch } = await import("@repo/platform/engine/modules/mail/inbound/watch");
      return runInboundWatch();
    },
  },
  {
    key: "mail:inbound-reconcile",
    label: "Notification rule capture drift",
    // Brings each engine's armed BCC rows back in line with the rules that exist.
    // Separate from the one-minute read sweep above because it costs SSH per mail
    // server and repairs nothing latency-sensitive: a `scope: "all"` rule picking up
    // a domain added after it was written, an arm/disarm that failed mid-write, or a
    // collector mailbox an operator deleted by hand.
    //
    // Deliberately NOT the defence against an unpruned collector filling /var/vmail —
    // the write path disarms what it orphans (GH-559). This is the backstop, so a
    // slow off-peak cadence is right. Off the :00/:30 marks.
    defaultCron: "17 */2 * * *",
    available: () => platform().target !== "cloud",
    run: async () => {
      const { runInboundReconcile } = await import("@repo/platform/engine/modules/mail/inbound/watch");
      return runInboundReconcile();
    },
  },
  {
    key: HEALTH_WATCH_JOB,
    label: "Container health watch",
    // Every minute. This is the ONLY thing that notices a container died after
    // its deploy window closed, and detection latency is roughly two ticks (a
    // fault must be seen twice before it alerts) — so the interval IS the
    // feature. Cheap by construction: one `docker ps -a` per server, and no DB
    // writes at all on a tick where nothing is wrong.
    defaultCron: "* * * * *",
    // Enabled by default on supported installations. Desktop checks run while
    // Openship is running; saved disable/schedule choices survive reconciliation.
    onDisabled: async () => {
      const { stopAllContainerEventWatchers } = await import("../monitoring/container-events");
      await stopAllContainerEventWatchers();
    },
    run: fleetPoll(() => runHealthWatch()),
  },
  {
    key: "incidents:prune",
    label: "Incident history prune",
    defaultCron: "51 4 * * *",
    run: async () => pruneResolvedIncidents(),
  },
  {
    key: "jobs:oneshot",
    label: "One-time job dispatcher",
    // Fires due one-time (scheduleType=once) custom jobs — the runner has no
    // delayed schedule, so we poll every minute.
    defaultCron: "* * * * *",
    run: async () => runDueOnceJobs(),
  },
  {
    key: "build-cache:gc",
    label: "Docker build-cache garbage collection",
    // Native build cache is daemon-wide and has no reliable project label, so it keeps a
    // 5 GiB LRU budget per Docker host; managed project caches use the disk-relative budget.
    defaultCron: "37 4 * * *",
    run: async () => {
      const r = await runBuildCacheGcSweep();
      return {
        scanned: r.hostsScanned,
        removed: r.cachesDeleted,
        bytesReclaimed: r.bytesReclaimed,
        failed: r.errors,
      };
    },
  },
  {
    key: "jobs:run-prune",
    label: "Job run history prune",
    defaultCron: "23 4 * * *",
    run: async () => {
      const cutoff = new Date(Date.now() - JOB_RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000);
      await repos.jobRun.pruneOlderThan(cutoff);
      return {};
    },
  },
];

export const SYSTEM_JOB_BY_KEY = new Map(SYSTEM_JOB_DEFS.map((d) => [d.key, d]));
