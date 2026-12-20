import { createHash } from "node:crypto";
import { AppError } from "@repo/core";
import type { Oblien } from "@repo/adapters";

export const sendingNamespace = (org: string) =>
  "openship-mail-" + createHash("sha256").update(org).digest("hex").slice(0, 32);

export const sendingLockKey = (org: string) => "managed-mail:sending:" + org;

type Tenants = Pick<Oblien["mail"]["tenants"], "getPolicy" | "updatePolicy">;
export type SendingPolicy = Awaited<ReturnType<Tenants["getPolicy"]>>;

type MarketingAction = { action: "status" | "pause" } | {
  action: "enable";
  rate: number;
  queueSeconds?: number;
  subscribe: (namespace: string) => Promise<void>;
};

/** Use the revision read under the sending lock. Never retry over a concurrent pause. */
export async function mailMarketingPolicy(
  tenants: Tenants,
  organizationId: string,
  command: MarketingAction,
  snapshot?: SendingPolicy,
) {
  if (!/^org_[a-zA-Z0-9_-]+$/.test(organizationId)) throw new AppError("Supply one OpenShip organization ID.", 400);
  const namespace = sendingNamespace(organizationId);
  const current = snapshot ?? await tenants.getPolicy(namespace);
  const { marketing, periodStart, periodEnd } = current;
  if (!marketing) throw new AppError("This mail provider does not expose a marketing policy.", 400);
  if (command.action === "status") return current;
  if (!periodStart || !periodEnd) throw new AppError("Configure the workspace's sending plan first.", 400);

  const paused = command.action === "pause";
  const maxPerSecond = command.action === "enable" ? command.rate : marketing.maxPerSecond;
  const queueSeconds = command.action === "enable" ? command.queueSeconds ?? marketing.queueSeconds : marketing.queueSeconds;
  if (command.action === "enable") {
    if (queueSeconds !== undefined && (!Number.isInteger(queueSeconds) || queueSeconds < 30 || queueSeconds > 60))
      throw new AppError("Choose a marketing queue duration of 30 to 60 whole seconds.", 400);
    const now = Date.now();
    if (!(Date.parse(periodStart) <= now && now < Date.parse(periodEnd)) || !current.daily || !current.period)
      throw new AppError("This workspace has no current sending allowance.", 400);
    const ceiling = Math.floor(current.burst * (100 - marketing.reservedPercent) / 100);
    if (!Number.isSafeInteger(maxPerSecond) || maxPerSecond < 1 || maxPerSecond > ceiling)
      throw new AppError(`Choose a positive recipient rate within the available marketing capacity (${ceiling}/s).`, 400);
    // Repair the signed subscription even for a previously approved workspace.
    // Never enable campaigns if registration fails or the policy revision changed.
    await command.subscribe(namespace);
  }
  if (marketing.paused === paused && marketing.maxPerSecond === maxPerSecond && marketing.queueSeconds === queueSeconds)
    return current;
  const updated = await tenants.updatePolicy(namespace, {
    ...current, periodStart, periodEnd,
    marketing: { ...marketing, maxPerSecond, paused, ...(queueSeconds !== undefined && { queueSeconds }) },
  });
  if (updated.marketing?.paused !== paused || updated.marketing.maxPerSecond !== maxPerSecond)
    throw new AppError("Could not confirm the newsletter policy.", 502);
  return updated;
}
