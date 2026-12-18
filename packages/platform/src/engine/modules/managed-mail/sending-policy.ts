import { createHash } from "node:crypto";
import type { Oblien } from "@repo/adapters";

export const sendingNamespace = (org: string) =>
  "openship-mail-" + createHash("sha256").update(org).digest("hex").slice(0, 32);

type MarketingAction = { action: "status" | "pause" } | { action: "enable"; rate: number };

/** Operator only. The provider revision protects concurrent plan renewals and pauses. */
export async function mailMarketingPolicy(
  tenants: Pick<Oblien["mail"]["tenants"], "getPolicy" | "updatePolicy">,
  organizationId: string,
  command: MarketingAction,
) {
  if (!/^org_[a-zA-Z0-9_-]+$/.test(organizationId)) throw new Error("Supply one OpenShip organization ID.");
  const namespace = sendingNamespace(organizationId);
  const current = await tenants.getPolicy(namespace);
  const { marketing, periodStart, periodEnd } = current;
  if (!marketing) throw new Error("This mail provider does not expose a marketing policy.");
  if (command.action === "status") return current;
  if (!periodStart || !periodEnd) throw new Error("Configure the workspace's sending plan first.");

  const paused = command.action === "pause";
  const maxPerSecond = command.action === "enable" ? command.rate : marketing.maxPerSecond;
  if (!paused) {
    const now = Date.now();
    if (!(Date.parse(periodStart) <= now && now < Date.parse(periodEnd)) || !current.daily || !current.period)
      throw new Error("This workspace has no current sending allowance.");
    const ceiling = Math.floor(current.burst * (100 - marketing.reservedPercent) / 100);
    if (!Number.isSafeInteger(maxPerSecond) || maxPerSecond < 1 || maxPerSecond > ceiling)
      throw new Error(`Choose a positive recipient rate within the available marketing capacity (${ceiling}/s).`);
  }
  if (marketing.paused === paused && marketing.maxPerSecond === maxPerSecond) return current;
  return tenants.updatePolicy(namespace, {
    ...current, periodStart, periodEnd,
    marketing: { ...marketing, maxPerSecond, paused },
  });
}
