import { repos } from "@repo/db";
import { diagnostics } from "@repo/core/diagnostics";
import { scheduleSystemJob } from "../../lib/system-jobs";
import { reconcileRecipientPacks } from "./recipient-packs";
import { reconcileSendingReceipts } from "./sending-quota";
import { reconcileSending } from "./sending";
import { dedicatedFleet, renewDedicatedWorkerAccess } from "./dedicated-fleet";
import { warmMailFleet } from "./fleet";
import { reconcileMailChange } from "./plan-change";

export async function startManagedMail() {
  await scheduleSystemJob({
    jobId: "managed-mail:recipient-packs", cronExpression: "* * * * *",
    run: async () => { await reconcileRecipientPacks(); return { ok: true }; },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:receipts", cronExpression: "* * * * *",
    run: async () => { await reconcileSendingReceipts(); return { ok: true }; },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:prepare",
    cronExpression: "* * * * *",
    run: async () => {
      await warmMailFleet();
      return { ok: true };
    },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:installer-access", cronExpression: "*/5 * * * *",
    run: async () => {
      const fleet = dedicatedFleet();
      if (!fleet) return { renewed: 0 };
      const before = new Date(Date.now() + 20 * 60_000);
      const rows = await repos.managedMail.workersDueForSshRenewal(before);
      for (const row of rows) {
        try {
          await renewDedicatedWorkerAccess(row, fleet, before);
        } catch {
          diagnostics.warn("managed-mail", "Dedicated installer access renewal will retry.", { serviceId: row.id });
        }
      }
      return { checked: rows.length };
    },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:plan-changes",
    cronExpression: "* * * * *",
    run: async () => {
      for (const { organizationId, target } of await repos.managedMail.unfinishedChanges()) {
        if (!organizationId) continue;
        try {
          await reconcileMailChange(organizationId, target);
        } catch (error) {
          diagnostics.warn(
            "managed-mail",
            "Mail subscription change will retry.",
            { target },
            error,
          );
        }
      }
      return { ok: true };
    },
  });
  await scheduleSystemJob({
    jobId: "managed-mail:renew",
    cronExpression: "*/15 * * * *",
    run: async () => {
      const accounts = await repos.managedMail.senders();
      let failed = 0;
      for (const { organizationId } of accounts) {
        try {
          await reconcileSending(organizationId);
        } catch {
          // diagnostics-ignore: aggregate per-workspace failures into the retry warning below.
          failed++;
        }
      }
      if (failed)
        diagnostics.warn("managed-mail", "Mail allowance reconciliation will retry.", { failed });
      return { accounts: accounts.length, failed };
    },
  });
}
