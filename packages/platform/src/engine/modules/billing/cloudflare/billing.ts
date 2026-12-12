import {
  AppError,
  BillingTotals,
  type BillingAccessStatus,
  type ProviderBillingData,
  type providerBillingPeriod,
} from "@repo/core";
import { z } from "zod";
import { CloudflareApiError, cloudflareFetch, cloudflareList } from "../../../lib/cloudflare-api";

type Period = NonNullable<ReturnType<typeof providerBillingPeriod>>;
const currency = z.string().regex(/^[A-Z]{3}$/);
const timestamp = z.iso
  .datetime({ offset: true })
  .transform((date) => new Date(date).toISOString());
const name = z.string().trim().min(1);
const eventSchema = z.object({
  id: name,
  type: name,
  amount: z.number(),
  currency,
  invoice_id: z.string().trim().nullish(),
  external_invoice_id: z.string().trim().nullish(),
  source_invoice_id: z.string().trim().nullish(),
});

// History records transactions separately from metered costs. Keep invoice
// references only. Hosted payment links can grant access to private documents.
async function history(token: string, base: string, period: Period) {
  const events = await cloudflareList<{ occurred_at?: string }>(
    token,
    base + "/billing/history",
    50,
  );
  const activity: NonNullable<ProviderBillingData["activity"]> = [];
  const ids = new Set<string>();
  const invoices = new Set<string>();
  for (const row of events) {
    const date = timestamp.parse(row?.occurred_at);
    if (date < period.start || date >= period.end) continue;
    const event = eventSchema.parse(row);
    if (ids.has(event.id)) continue;
    ids.add(event.id);
    const invoiceId = event.invoice_id || event.external_invoice_id || event.source_invoice_id;
    if (invoiceId) invoices.add(invoiceId);
    activity.push({
      id: event.id,
      date,
      kind: event.type,
      amount: { amount: String(event.amount), currency: event.currency },
      ...(invoiceId && { invoiceId }),
    });
  }
  return {
    activity,
    invoices: Array.from(invoices, (id) => ({ id })),
    invoiceAccess: "available" as const,
  };
}

const usageSchema = z.object({
  BillingAccountId: name,
  ChargePeriodStart: timestamp,
  ChargePeriodEnd: timestamp,
  BilledCost: z.number(),
  BillingCurrency: currency,
  ServiceName: name,
  ServiceFamilyName: z.string().trim().nullish(),
  ConsumedQuantity: z.number(),
  ConsumedUnit: z.string().trim(),
});

function charge({ unit, value }: { unit: string; value: string }) {
  return { amount: value, currency: unit };
}

async function meteredUsage(token: string, base: string, account: string, period: Period) {
  // /billable-usage requires the subscription's billing-cycle anchor in the
  // query. Include the preceding month's anchor to cover the start of the
  // selected month even before this month's renewal. Only keep in-month days.
  const previous = new Date(period.start);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  const query = new URLSearchParams({
    from: previous.toISOString().slice(0, 10),
    to: new Date(Date.parse(period.end) - 1).toISOString().slice(0, 10),
  });
  const rows = z
    .array(usageSchema)
    .parse(await cloudflareFetch(token, base + "/billable-usage?" + query));
  // Some accounts have invoice history but no coverage in the usage API.
  // Only look up coverage for an ambiguous empty response.
  if (!rows.length) {
    const info = await cloudflareFetch<{ covered: boolean }>(token, base + "/billable-usage/info");
    if (info?.covered === false)
      return { charges: [], costAccess: "portal" as const, usageAccess: "portal" as const };
    if (info?.covered !== true)
      throw new AppError("Cloudflare returned invalid billing coverage.", 502);
  }
  const charges = new BillingTotals(),
    daily = new BillingTotals(),
    services = new BillingTotals(),
    usage = new BillingTotals();
  for (const row of rows) {
    const date = row.ChargePeriodStart.slice(0, 10);
    if (row.BillingAccountId !== account || row.ChargePeriodEnd <= row.ChargePeriodStart)
      throw new AppError("Cloudflare returned an invalid usage record.", 502);
    if (date >= period.end || row.ChargePeriodEnd <= period.start + "T00:00:00.000Z") continue;
    if (date < period.start || row.ChargePeriodEnd > period.end + "T00:00:00.000Z")
      throw new AppError("Cloudflare returned usage spanning multiple reporting periods.", 502);
    // Only per-period values are additive. Cloudflare also sends cumulative costs.
    charges.add("", row.BillingCurrency, row.BilledCost);
    daily.add(date, row.BillingCurrency, row.BilledCost);
    services.add(row.ServiceFamilyName || row.ServiceName, row.BillingCurrency, row.BilledCost);
    usage.add(row.ServiceName, row.ConsumedUnit, row.ConsumedQuantity);
  }
  return {
    costAccess: "available" as const,
    usageAccess: "available" as const,
    charges: charges.values().map(charge),
    daily: daily
      .values()
      .map((row) => ({ date: row.name, amount: charge(row) }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    services: services.values().map((row) => ({ name: row.name, amount: charge(row) })),
    usage: usage.values(),
  };
}

function accessFailure(error: unknown): BillingAccessStatus {
  if (error instanceof CloudflareApiError) {
    if ([401, 403].includes(error.providerStatus)) return "permission";
    if (error.providerStatus === 404) return "portal";
  }
  return "unavailable";
}

export function cloudflareBilling(account: string, token: string) {
  if (!/^[a-f0-9]{32}$/.test(account) || !token?.trim())
    throw new AppError("Enter a Cloudflare account ID and API token.", 400);
  const base = "/accounts/" + account;
  return {
    scope: account,
    async verify() {
      const events = await cloudflareFetch<unknown>(token, base + "/billing/history?per_page=1");
      if (!Array.isArray(events))
        throw new AppError("Cloudflare returned invalid billing history.", 502);
    },
    async read(period: Period): Promise<ProviderBillingData> {
      const [transactions, costs] = await Promise.all([
        history(token, base, period).catch((error) => ({
          // diagnostics-ignore: Invoices and usage have separate grants. Return the invoice permission state.
          invoices: [],
          invoiceAccess: accessFailure(error),
        })),
        meteredUsage(token, base, account, period).catch((error) => {
          // diagnostics-ignore: Return the independent metering permission state without provider response data.
          const access = accessFailure(error);
          return { charges: [], costAccess: access, usageAccess: access };
        }),
      ]);
      return { provisional: period.current, ...transactions, ...costs };
    },
  };
}
