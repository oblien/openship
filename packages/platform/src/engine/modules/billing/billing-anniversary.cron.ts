/**
 * Oblien renews subscriptions and resets usage. This job only repairs the local
 * display/permission mirror when webhook delivery is delayed or missed. Explicit
 * complimentary grants renew their Mode A allowance through the same reconciler.
 */
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { and, asc, db, gt, isNotNull, repos, schema } from "@repo/db";
import { env } from "../../config/env";
import { cacheStore } from "../../lib/cache-store/index";
import { tryWithProvisionLock } from "../../lib/provision-lock";
import { getJobRunner } from "../../lib/job-runner/index";
import { reconcileOblienEntitlement } from "./billing-oblien-quota";

// Keep the existing five-minute budgets (200 workspaces, 50 Manage accounts),
// but leave the top of each minute free for scheduled customer workloads.
const WORKSPACE_BATCH = 40;
const MANAGEMENT_BATCH = 10;

// BullMQ can dispatch consecutive ticks to different replicas. Claim a page
// once per minute and release the lock before any provider calls. Losing this
// cursor only restarts a scan; billing authority always comes from Oblien.
type Sweep = { cursor?: string; started: number; minute: number };
async function claimPage<T>(name: string, limit: number,
  list: (after: string | undefined, take: number) => Promise<T[]>, key: (row: T) => string): Promise<T[]> {
  const store = await cacheStore<Sweep>("billing-sweeps");
  return await tryWithProvisionLock(`billing:sweep:${name}`, async () => {
    const previous = await store.get(name);
    const minute = Math.floor(Date.now() / 60_000);
    // A small installation should still be checked only every five minutes.
    if (previous && (previous.minute === minute || (!previous.cursor && minute < previous.started + 5))) return [];
    // Look ahead one row so an exact multiple never costs an empty tick.
    const rows = await list(previous?.cursor, limit + 1);
    const cursor = rows.length > limit ? key(rows[limit - 1]!) : undefined;
    await store.set(name, { cursor, started: previous?.cursor ? previous.started : minute, minute }, 3600);
    return rows.slice(0, limit);
  }) ?? [];
}

export interface ReconcileStats {
  scanned: number;
  corrected: number;
  uncapped: number;
  statusFixed: number;
  errors: number;
}

export async function runEntitlementReconcile(): Promise<ReconcileStats> {
  const stats: ReconcileStats = { scanned: 0, corrected: 0, uncapped: 0, statusFixed: 0, errors: 0 };
  if (!env.CLOUD_MODE) return stats;
  // Each subscribed server is a billing owner. An organization-level pass would
  // select the same server twice, or fail when the customer owns several.
  // Keyset pagination reaches every server instead of repeating the first batch.
  const { id, organizationId, namespace } = schema.cloudWorkspace;
  const workspaces = await claimPage("workspaces", WORKSPACE_BATCH,
    (after, take) => db.select({ id, organizationId }).from(schema.cloudWorkspace)
      .where(and(isNotNull(namespace), after ? gt(id, after) : undefined)).orderBy(asc(id)).limit(take),
    row => row.id);
  for (const workspace of workspaces) {
    stats.scanned += 1;
    const drift = await reconcileOblienEntitlement(workspace.organizationId, workspace.id);
    if (!drift) { stats.errors += 1; continue; }
    if (drift.quotaMissing) stats.uncapped += 1;
    if (drift.changed) stats.corrected += 1;
    if (drift.statusNow !== drift.statusWas) stats.statusFixed += 1;
    try {
      const { requestPaidWorkspaceProvisioning } = await import("../cloud-workspaces/cloud-workspace.service");
      await requestPaidWorkspaceProvisioning(workspace.organizationId, workspace.id);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/billing/billing-anniversary.cron"); stats.errors += 1; }
  }
  return stats;
}

export async function scheduleBillingAnniversary(): Promise<void> {
  if (!env.CLOUD_MODE) return;
  const runner = await getJobRunner();
  await runner.scheduleRecurring({
    // Replaces the old recurring entry so a rollout cannot leave a reset job live.
    jobId: "billing:anniversary-reset",
    cronExpression: "15 * * * * *",
    onTick: async () => {
      try {
        const stats = await runEntitlementReconcile();
        if (stats.corrected || stats.uncapped || stats.errors) console.log("[billing-reconcile]", stats);
      } catch (error) {
        errorDiagnostics.error("platform/engine/modules/billing/billing-anniversary.cron", "[billing-reconcile] sweep failed", error);
      }
    },
  });
  await runner.scheduleRecurring({
    jobId: "billing:management-subscriptions",
    cronExpression: "45 * * * * *",
    onTick: async () => {
      const { syncManagementBilling } = await import("./management.service");
      const rows = await claimPage("management", MANAGEMENT_BATCH,
        (after, take) => repos.managementBilling.listReady(after, take), row => row.organizationId);
      for (const row of rows) {
        try { await syncManagementBilling(row.organizationId); }
        catch (error) { observeCaughtError(error, "platform/engine/modules/billing/billing-anniversary.cron"); }
      }
    },
  });
  await runner.scheduleRecurring({
    jobId: "billing:checkout-drafts",
    cronExpression: "7,22,37,52 * * * *",
    onTick: async () => {
      try {
        const { runCheckoutDraftCleanup } = await import("./checkout-draft-cleanup");
        const stats = await runCheckoutDraftCleanup();
        if (stats.removed || stats.errors) console.log("[billing-checkout-drafts]", stats);
      } catch (error) {
        observeCaughtError(error, "platform/engine/modules/billing/billing-anniversary.cron");
      }
    },
  });
  await runner.scheduleRecurring({
    jobId: "billing:actions-payments",
    cronExpression: "* * * * *",
    onTick: async () => {
      try {
        const { runActionsPaymentReconcile } = await import("../actions/billing-application");
        await runActionsPaymentReconcile();
      } catch (error) {
        errorDiagnostics.error("platform/engine/modules/billing/billing-anniversary.cron", "[actions-payment-reconcile] sweep failed", error);
      }
    },
  });
}

export const scheduleBillingReset = scheduleBillingAnniversary;
