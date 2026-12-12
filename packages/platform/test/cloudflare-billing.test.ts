import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cloudflareCanListZones,
  getCredentialProvider,
  validateCredentialValues,
} from "@repo/core";
import { cloudflareBilling } from "../src/engine/modules/billing/cloudflare-billing";
import {
  cloudflareServiceChecks,
  verifyCredentialValues,
} from "../src/engine/modules/credentials/verify";

vi.mock("../src/engine/config/env", () => ({ env: {} }));

const account = "a".repeat(32);
const token = "cfat_fixture";
const base = "https://api.cloudflare.com/client/v4/accounts/" + account;
const period = { start: "2026-01-01", end: "2026-02-01", current: false };
const event = {
  id: "charge",
  type: "charge",
  occurred_at: "2026-01-05T00:00:00.0000Z",
  amount: 15,
  currency: "USD",
  invoice_id: "invoice",
  hosted_invoice_url: "https://example.invalid/private-link",
};
const usage = {
  BillingAccountId: account,
  BillingCurrency: "USD",
  ChargePeriodStart: "2026-01-01T00:00:00Z",
  ChargePeriodEnd: "2026-01-02T00:00:00Z",
  ServiceName: "Workers requests",
  ServiceFamilyName: "Workers",
  BilledCost: 0.1,
  CumulatedContractedCost: 127.7,
  ConsumedQuantity: 400,
  ConsumedUnit: "Requests",
};

function fixture(history: unknown[] | number, billable: unknown[] | number, covered = true) {
  const calls: URL[] = [];
  const responses = new Map<string, unknown>([
    [base + "/billing/history", history],
    [base + "/billable-usage", billable],
    [base + "/billable-usage/info", { covered }],
  ]);
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push(url);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + token);
    const path = url.origin + url.pathname;
    const result = responses.get(path);
    if (!result) throw new Error("Unexpected Cloudflare request " + path);
    return typeof result === "number"
      ? Response.json(
          { success: false, errors: [{ message: "upstream " + token }] },
          { status: result },
        )
      : Response.json({ success: true, result });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("Cloudflare billing-only connections", () => {
  const provider = getCredentialProvider("cloudflare")!;
  const fields = { accountId: account, manageDns: "off", readBilling: "on" };
  const verify = (publicFields: Record<string, string> = fields) =>
    verifyCredentialValues(provider, {
      selector: null,
      publicFields,
      secrets: { apiToken: token },
    });

  it("checks a single history row without DNS, Workers, R2 or usage requests", async () => {
    const calls = fixture([], []);
    expect(
      validateCredentialValues(provider, { ...fields, apiToken: token, accountId: "" }),
    ).toEqual([expect.stringContaining("Cloudflare account ID")]);
    expect(cloudflareCanListZones(fields)).toBe(false);
    expect(await verify()).toEqual({ ok: true });
    expect(calls.map(String)).toEqual([base + "/billing/history?per_page=1"]);
  });

  it("redacts upstream errors and rejects malformed history", async () => {
    fixture(403, []);
    const denied = await verify();
    expect(denied).toMatchObject({
      ok: false,
      reason: expect.stringContaining("read billing history"),
    });
    expect(JSON.stringify(denied)).not.toContain(token);
    vi.stubGlobal("fetch", async () => Response.json({ success: true, result: {} }));
    expect(await verify()).toMatchObject({ ok: false });
  });

  it("rechecks a different account and lets an existing connection revoke billing without granting DNS", async () => {
    const disabled = { ...fields, readBilling: "off" };
    expect(cloudflareServiceChecks({ ...fields, accountId: "b".repeat(32) }, fields).billing).toBe(
      true,
    );
    expect(cloudflareServiceChecks(fields, fields).billing).toBeFalsy();
    expect(cloudflareServiceChecks(fields, disabled).billing).toBe(true);
    expect(Object.values(cloudflareServiceChecks(disabled, fields)).some(Boolean)).toBe(false);
    expect(cloudflareCanListZones(disabled)).toBe(false);
    const calls = fixture([], []);
    expect(await verify(disabled)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });

  it.each([
    { manageDns: "on" },
    { manageWorkers: "on" },
    { verifyR2: "on" },
    { dnsAccess: "discovery" },
  ])("leaves billing checks to imports for connections with %j", (service) => {
    const combined = { ...fields, ...service };
    const existing = { ...combined, readBilling: "off" };
    expect(cloudflareServiceChecks(combined)).toEqual(cloudflareServiceChecks(existing));
    expect(Object.values(cloudflareServiceChecks(combined, existing)).some(Boolean)).toBe(false);
  });
});

describe("Cloudflare account billing", () => {
  it("sums only in-month metered costs, keeping currencies, units and transaction amounts separate", async () => {
    const calls = fixture(
      [event],
      [
        {
          ...usage,
          ChargePeriodStart: "2025-12-31T00:00:00Z",
          ChargePeriodEnd: "2026-01-01T00:00:00Z",
        },
        {
          ...usage,
          ChargePeriodStart: "2026-01-31T00:00:00Z",
          ChargePeriodEnd: "2026-02-01T00:00:00Z",
          BilledCost: 0.2,
        },
        usage,
        { ...usage, ServiceName: "Workers CPU", ConsumedUnit: "ms", BilledCost: 0 },
        {
          ...usage,
          ServiceFamilyName: null,
          ServiceName: "R2 storage",
          BillingCurrency: "EUR",
          ConsumedUnit: "GB-months",
          BilledCost: 0.0000001,
        },
        {
          ...usage,
          ChargePeriodStart: "2026-02-01T00:00:00Z",
          ChargePeriodEnd: "2026-02-02T00:00:00Z",
        },
      ],
    );
    const report = await cloudflareBilling(account, token).read(period);
    expect(calls.map(String)).toEqual([
      base + "/billing/history?per_page=50&page=1",
      base + "/billable-usage?from=2025-12-01&to=2026-01-31",
    ]);
    const usd = { amount: "0.3", currency: "USD" },
      eur = { amount: "0.0000001", currency: "EUR" };
    expect(report).toMatchObject({
      provisional: false,
      costAccess: "available",
      usageAccess: "available",
      invoiceAccess: "available",
      charges: [usd, eur],
      services: [
        { name: "Workers", amount: usd },
        { name: "R2 storage", amount: eur },
      ],
      daily: [
        { date: "2026-01-01", amount: { currency: "USD", amount: "0.1" } },
        { date: "2026-01-01", amount: eur },
        { date: "2026-01-31", amount: { currency: "USD", amount: "0.2" } },
      ],
      usage: [
        { name: "Workers requests", value: "800", unit: "Requests" },
        { name: "Workers CPU", value: "400", unit: "ms" },
        { name: "R2 storage", value: "400", unit: "GB-months" },
      ],
      activity: [{ id: "charge", amount: { currency: "USD", amount: "15" } }],
    });
    expect(report.invoices).toEqual([{ id: "invoice" }]);
    expect(JSON.stringify(report)).not.toContain("private-link");
  });

  it("preserves transaction and invoice references without metered cost access", async () => {
    const calls = fixture(
      [
        event,
        event,
        {
          ...event,
          id: "payment",
          type: "payment",
          invoice_id: null,
          external_invoice_id: "invoice",
        },
        { ...event, id: "refund", type: "refund", invoice_id: "", source_invoice_id: "second" },
        { ...event, id: "outside", occurred_at: "2026-01-11T00:00:00Z" },
      ],
      403,
    );
    const report = await cloudflareBilling(account, token).read({
      ...period,
      end: "2026-01-11",
      current: true,
    });
    expect(calls[1].searchParams.get("to")).toBe("2026-01-10");
    expect(report).toMatchObject({
      provisional: true,
      costAccess: "permission",
      usageAccess: "permission",
      invoiceAccess: "available",
      charges: [],
      invoices: [{ id: "invoice" }, { id: "second" }],
      activity: [
        { id: "charge" },
        { id: "payment", invoiceId: "invoice" },
        { id: "refund", invoiceId: "second" },
      ],
    });
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it("retains actual zero-cost usage when invoice history is denied", async () => {
    fixture(403, [{ ...usage, BilledCost: 0 }]);
    expect(await cloudflareBilling(account, token).read(period)).toMatchObject({
      invoiceAccess: "permission",
      invoices: [],
      costAccess: "available",
      charges: [{ amount: "0", currency: "USD" }],
      usage: [{ name: "Workers requests", value: "400", unit: "Requests" }],
    });
  });

  it.each([
    [true, "available"],
    [false, "portal"],
  ] as const)(
    "distinguishes an empty month from missing billing coverage when covered is %s",
    async (covered, access) => {
      const calls = fixture([], [], covered);
      const report = await cloudflareBilling(account, token).read(period);
      expect(String(calls.at(-1))).toBe(base + "/billable-usage/info");
      expect(report).toMatchObject({
        charges: [],
        invoices: [],
        activity: [],
        invoiceAccess: "available",
        costAccess: access,
        usageAccess: access,
      });
    },
  );

  it("keeps metered costs if billing history cannot be trusted", async () => {
    fixture([event, { ...event, occurred_at: null }], [usage]);
    const report = await cloudflareBilling(account, token).read(period);
    expect(report).toMatchObject({
      charges: [{ amount: "0.1", currency: "USD" }],
      invoices: [],
      invoiceAccess: "unavailable",
    });
    expect(report.activity).toBeUndefined();
  });

  it.each([
    { BillingAccountId: "b".repeat(32) },
    { BillingCurrency: "" },
    { BilledCost: null },
    { ChargePeriodStart: "2025-12-31T12:00:00Z" },
  ])("refuses partial or out-of-scope metered totals for %j", async (invalid) => {
    fixture([event], [usage, { ...usage, ...invalid }]);
    const report = await cloudflareBilling(account, token).read(period);
    expect(report).toMatchObject({
      costAccess: "unavailable",
      usageAccess: "unavailable",
      charges: [],
      invoiceAccess: "available",
    });
    expect(report.usage).toBeUndefined();
  });

  it.each([
    [401, "permission"],
    [403, "permission"],
    [404, "portal"],
    [503, "unavailable"],
  ] as const)(
    "reports access separately from an empty month on HTTP %i",
    async (status, access) => {
      fixture(status, status);
      expect(await cloudflareBilling(account, token).read(period)).toEqual({
        charges: [],
        invoices: [],
        costAccess: access,
        invoiceAccess: access,
        usageAccess: access,
        provisional: false,
      });
    },
  );
});
