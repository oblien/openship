/** Read-only release checks. Does not create tokens, checkouts, or resources. */
import { oblienApiBaseUrl, oblienApiUrl } from "@repo/adapters";
import { runtimeTarget } from "@repo/core";
import { assertOblienEntitlementMatchesSubscription, OblienBillingApi } from "@repo/platform/engine/lib/oblien-billing-api";
import { OBLIEN_WEBHOOK_EVENTS, oblienWebhookUrl } from "@repo/platform/engine/lib/oblien-webhook-config";
import { checkProtectedBuilder } from "./protected-builder-readiness";

const results: Array<{ check: string; ok: boolean; skipped?: boolean; detail?: string }> = [];
const record = (check: string, ok: boolean, detail?: string) => results.push({ check, ok, ...(detail ? { detail } : {}) });
const token = process.env.OBLIEN_TOKEN?.trim();
const apiBase = oblienApiBaseUrl(process.env.OBLIEN_API_URL);
record("Cloud mode", process.env.CLOUD_MODE === "true");
record("Oblien credentials configured", Boolean(token));
record("Webhook secret configured", Boolean(process.env.OBLIEN_WEBHOOK_SECRET));
record("Subscription purchases enabled", process.env.BILLING_ENABLED === "true");

const billing = new OblienBillingApi({ token, baseUrl: apiBase.toString() });
if (process.argv.includes("--mail-sending") || process.argv.includes("--dedicated-mail-fleet")) {
  const check = "Managed mail has no direct provider credentials";
  try {
    if (process.env.CLOUD_MODE !== "true" || !token) throw new Error("Missing Cloud configuration");
    const { Oblien } = await import("@repo/adapters");
    const { inspectMailSending } = await import("./mail-sending-readiness");
    const client = new Oblien({ token, baseUrl: apiBase.toString() });
    const { provisioned, unprovisioned, direct } = await inspectMailSending(client);
    record(check, direct.length === 0, `${provisioned} provisioned, ${unprovisioned} unprovisioned` +
      (direct.length ? ". Migrate and revoke direct keys in " + direct.join(", ") : ""));
  } catch {
    record(check, false, "Unable to verify the mail tenant and key inventory.");
  }
}
if (process.argv.includes("--dedicated-mail-fleet")) {
  const { parseDedicatedMailFleet, listDedicatedWorkerServers } =
    await import("@repo/platform/engine/modules/managed-mail/dedicated-worker");
  let fleet: ReturnType<typeof parseDedicatedMailFleet> = null;
  try {
    fleet = parseDedicatedMailFleet(process.env.OPENSHIP_MAIL_DEDICATED_FLEET);
    record("Automatic dedicated mail fleet configured", !!fleet, fleet ? undefined : "Set OPENSHIP_MAIL_DEDICATED_FLEET on the SaaS API.");
  } catch {
    record("Automatic dedicated mail fleet configured", false, "Check the dedicated fleet settings.");
  }
  if (fleet) {
    const [worker] = await Promise.allSettled([listDedicatedWorkerServers(fleet)]);
    record("Dedicated mail worker inventory readable", worker.status === "fulfilled");
    if (fleet.dns) {
      const { resolveDnsProvider } = await import("@repo/platform/engine/modules/dns/registry");
      const [dns] = await Promise.allSettled([
        resolveDnsProvider(fleet.dns.provider).listRecords({ apiToken: fleet.dns.token }, fleet.dns.zoneId, { name: fleet.dns.domain, type: "MX" }),
      ]);
      record("Dedicated mail DNS zone readable", dns.status === "fulfilled");
    }
  }
}
const checks = await Promise.allSettled([
  (async () => {
    await billing.assertResellerSupport();
    record(
      "Provider reseller contract",
      true,
      "Supports saved offers, renewal grace and namespace resource caps",
    );
  })(),
  (async () => {
    const catalog = await billing.assertMonthlyCapacitySupport();
    record("Monthly capacity purchases", true, `Stripe monthly capacity is published under ${catalog.tariffId}`);
  })(),
  (async () => {
    const defaults = await billing.getDefaults();
    record("Zero-credit automatic namespace policy", defaults.autoApply && defaults.quotaLimit === 0 && defaults.overdraft === 0 && defaults.suspendThreshold === 0 && defaults.onOverdraftAction === "stop_workspaces",
      `autoApply=${defaults.autoApply}, quotaLimit=${defaults.quotaLimit}, overdraft=${defaults.overdraft}, suspendThreshold=${defaults.suspendThreshold}, action=${defaults.onOverdraftAction}`);
  })(),
  (async () => {
    const callback = oblienWebhookUrl(process.env.OBLIEN_WEBHOOK_URL, runtimeTarget.api);
    if (!token) throw new Error("Oblien credentials are missing");
    const response = await fetch(oblienApiUrl(apiBase, "/webhooks"), {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Webhook registry HTTP ${response.status}`);
    const body = await response.json() as { success: boolean; webhooks?: Array<{ url: string; active: boolean; namespace?: string | null; events: string[]; secret?: string | null }> };
    const webhook = body.success ? body.webhooks?.find((item) => item.url === callback && !item.namespace && item.active) : undefined;
    const missing = OBLIEN_WEBHOOK_EVENTS.filter((event) => !webhook || !webhook.events.includes(event));
    const maskedSecret = typeof webhook?.secret === "string" && /^[*•＊…]+$/u.test(webhook.secret);
    const matchingSecret = Boolean(webhook?.secret && webhook.secret === process.env.OBLIEN_WEBHOOK_SECRET);
    record("Account-wide signed billing webhook", Boolean(webhook && (maskedSecret || matchingSecret) && missing.length === 0),
      !webhook ? "No active account-wide webhook matches the configured callback"
        : !maskedSecret && !matchingSecret ? "The registered signing secret does not match the API environment"
          : `Missing events: ${missing.join(", ") || "none"}`);
    if (maskedSecret) {
      results.push({ check: "Webhook signing secret match", ok: true, skipped: true,
        detail: "Oblien masks the registered secret. Confirm a signed delivery reaches the deployed API; registry inspection cannot compare secrets." });
    }
  })(),
  (async () => {
    if (!token) throw new Error("Oblien credentials are missing");
    const response = await fetch(oblienApiUrl(apiBase, "/namespaces?limit=1"), {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Namespace registry HTTP ${response.status}`);
    const body = await response.json() as { success: boolean; data?: Array<{ slug: string }> };
    if (!body.success || !Array.isArray(body.data)) throw new Error("Invalid namespace registry response");
    const namespace = body.data[0]?.slug;
    if (!namespace) {
      // A nonexistent namespace has no policy. Treating that fabricated name
      // as a customer incorrectly reports unlimited credit on a fresh account.
      // The automatic default policy is checked independently above.
      results.push({ check: "Customer namespace checks", ok: true, skipped: true,
        detail: "No namespaces exist yet. Re-run after the first customer opens billing to verify their allowance and subscription." });
      return;
    }
    const [state, entitlement] = await Promise.all([billing.getSubscription(namespace), billing.getEntitlement(namespace)]);
    assertOblienEntitlementMatchesSubscription(entitlement, state.subscription);
    record("Namespace entitlement and subscription", true, "The namespace's tier and billing period agree");
    record("Namespace billing contract", entitlement.tierId === "capacity" || entitlement.quota.limit !== null || entitlement.tierId === "enterprise",
      entitlement.tierId === "capacity"
        ? "Verified capacity contract; no secondary compute-credit allowance"
        : "Metered namespaces must not inherit unlimited account-owner credit");
  })(),
  (async () => {
    const digest = await checkProtectedBuilder();
    record("Protected BuildKit manifest", true, digest);
  })(),
]);
checks.forEach((result, index) => {
  if (result.status === "rejected") {
    // Never serialize provider bodies, headers, credentials, or webhook secrets.
    const error = result.reason;
    record(
      [
        "Provider reseller contract",
        "Monthly capacity purchases",
        "Namespace default policy",
        "Webhook registration",
        "Namespace entitlement and subscription",
        "Protected BuildKit manifest",
      ][index]!,
      false,
      error instanceof Error ? error.message : "Read failed",
    );
  }
});
console.log(JSON.stringify({ readOnly: true, checks: results, passed: results.every((result) => result.ok) }, null, 2));
process.exitCode = results.every((result) => result.ok) ? 0 : 1;
