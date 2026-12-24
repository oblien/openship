import { describe, expect, it } from "vitest";
import type { ProviderBillingData } from "@repo/core";
import { preserveBillingSections } from "./provider-billing.repo";

const cost = { amount: "1.25", currency: "USD" };
const ready: ProviderBillingData = {
  charges: [cost],
  provisional: true,
  costAccess: "available",
  invoices: [{ id: "invoice", total: cost }],
  invoiceAccess: "available",
  activity: [{ id: "event", date: "2026-06-01", kind: "charge", amount: cost }],
  usage: [{ name: "Compute", unit: "hours", value: "5" }],
  usageAccess: "available",
  daily: [{ date: "2026-06-01", amount: cost }],
  services: [{ name: "Compute", amount: cost }],
};
const initial = {
  organizationId: "team",
  month: "2026-06",
  provider: "aws" as const,
  scope: "123456789012",
  accountName: "Primary",
  importedAt: new Date("2026-06-02T12:00:00Z"),
  data: ready,
};
const empty: ProviderBillingData = {
  charges: [],
  invoices: [],
  usage: [],
  provisional: false,
  invoiceAccess: "available",
  costAccess: "available",
  usageAccess: "available",
};

describe("provider billing snapshots", () => {
  it("keeps previous charges and usage, accepts new invoices and preserves original dates over repeated failures", () => {
    const denied = {
      ...empty,
      invoices: [{ id: "new" }],
      costAccess: "permission" as const,
      usageAccess: "unavailable" as const,
    };
    const first = preserveBillingSections(initial, denied);
    const time = initial.importedAt.toISOString();
    expect(first).toEqual({
      ...denied,
      charges: ready.charges,
      usage: ready.usage,
      services: ready.services,
      daily: ready.daily,
      previousCostsAt: time,
      previousUsageAt: time,
      provisional: true,
    });
    const repeated = preserveBillingSections(
      {
        ...initial,
        data: first,
        importedAt: new Date("2026-06-03T12:00:00Z"),
      },
      denied,
    );
    expect(repeated).toEqual(first);
    expect(preserveBillingSections({ ...initial, data: repeated }, empty)).toEqual(empty);
  });

  it("retains the invoice ledger only when an invoice check fails", () => {
    const update = { ...empty, invoiceAccess: "permission" as const };
    expect(preserveBillingSections(initial, update)).toEqual({
      ...update,
      invoices: ready.invoices,
      activity: ready.activity,
      previousInvoicesAt: initial.importedAt.toISOString(),
    });
    expect(preserveBillingSections({ ...initial, data: empty }, update)).toEqual(update);
  });
});
