import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCredentialProvider, providerBillingPeriod } from "@repo/core";

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock("@repo/platform/engine/lib/safe-fetch", () => ({ safeFetch: h.safeFetch }));

import {
  digitaloceanBillingRequest,
  digitaloceanList,
  digitaloceanRequest,
} from "@repo/platform/engine/lib/digitalocean-api";
import { digitalOceanBilling } from "@repo/platform/engine/modules/billing/digitalocean-billing";
import { verifyCredentialValues } from "@repo/platform/engine/modules/credentials/verify";

const token = "dop_v1_private";
const response = (body: unknown, status = 200) => ({
  status,
  ok: status >= 200 && status < 300,
  json: vi.fn(async () => body),
});

beforeEach(() => vi.resetAllMocks());

describe("DigitalOcean billing", () => {
  const now = new Date("2026-05-10T00:00:00Z");
  const current = providerBillingPeriod("2026-05", now)!;
  const closed = providerBillingPeriod("2026-04", now)!;
  const team = "c7b0cb87-7156-4d0a-a243-38e630d93bf0";
  const account = { uuid: "a".repeat(32), team: { uuid: team } };
  const invoice = {
    invoice_id: "INV-1",
    invoice_uuid: "1".repeat(32),
    invoice_period: "2026-04",
    amount: "0.1",
  };
  const next = { pages: { next: "https://example.invalid/steal" } };
  const api = "https://api.digitalocean.com/v2";
  const invoices = api + "/customers/my/invoices";

  it("checks a billing-only token against team and invoice endpoints without DNS access", async () => {
    h.safeFetch
      .mockResolvedValueOnce(response({ account }))
      .mockResolvedValueOnce(response({ invoices: [] }));
    expect(
      await verifyCredentialValues(getCredentialProvider("digitalocean")!, {
        selector: null,
        publicFields: { manageDns: "off", readBilling: "on" },
        secrets: { apiToken: token },
      }),
    ).toEqual({ ok: true, billingScope: "do:team:" + team });
    expect(h.safeFetch.mock.calls.map((call) => call[0])).toEqual([
      api + "/account",
      invoices + "?per_page=1",
    ]);
  });

  it("reports billing permission errors without suggesting domain scopes", async () => {
    h.safeFetch
      .mockResolvedValueOnce(response({ account }))
      .mockResolvedValueOnce(response({}, 403));
    expect(
      await verifyCredentialValues(getCredentialProvider("digitalocean")!, {
        selector: null,
        publicFields: { manageDns: "off", readBilling: "on" },
        secrets: { apiToken: token },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("billing:read") });
  });

  async function connect() {
    h.safeFetch.mockResolvedValueOnce(response({ account }));
    return digitalOceanBilling(token);
  }

  it.each(["/domains", "/customers/my/invoices/../../balance", "//example.invalid/account"])(
    "rejects an out-of-scope billing path %s before sending credentials",
    async (path) => {
      await expect(digitaloceanBillingRequest(token, path)).rejects.toMatchObject({
        providerStatus: 400,
      });
      expect(h.safeFetch).not.toHaveBeenCalled();
    },
  );

  it.each([401, 403])("requires team access when account lookup returns %s", async (status) => {
    const denied = response({ message: token }, status);
    h.safeFetch.mockResolvedValueOnce(denied);
    await expect(digitalOceanBilling(token)).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/account:read.*billing:read/),
    });
    expect(denied.json).not.toHaveBeenCalled();
    expect(h.safeFetch).toHaveBeenCalledOnce();
  });

  it("refuses to scope billing to the user when the team is missing", async () => {
    h.safeFetch.mockResolvedValueOnce(response({ account: { uuid: account.uuid } }));
    await expect(digitalOceanBilling(token)).rejects.toMatchObject({ statusCode: 502 });
  });

  it("uses the team's current preview without presenting it as an issued invoice", async () => {
    const billing = await connect();
    expect(billing.scope).toBe("do:team:" + team);
    h.safeFetch
      .mockResolvedValueOnce(
        response({
          invoices: [invoice],
          invoice_preview: { invoice_period: "2026-05", amount: "4.25" },
        }),
      )
      .mockResolvedValueOnce(response({ invoice_items: [{ product: "Spaces", amount: "4.25" }] }));
    expect(await billing.read(current)).toMatchObject({
      provisional: true,
      charges: [{ currency: "USD", amount: "4.25" }],
      invoices: [],
      services: [{ name: "Spaces", amount: { currency: "USD", amount: "4.25" } }],
      usage: [],
    });
    expect(h.safeFetch.mock.calls.map(([url]) => url)).toEqual([
      api + "/account",
      invoices + "?per_page=200&page=1",
      invoices + "/preview?per_page=200&page=1",
    ]);
  });

  it("paginates invoices and items on the fixed host and aggregates each invoice once", async () => {
    const billing = await connect();
    const second = { ...invoice, invoice_id: "INV-2", invoice_uuid: "2".repeat(32), amount: "0.2" };
    const item = { product: "Droplets", amount: "0.11", duration: "0.1", duration_unit: "Hours" };
    h.safeFetch
      .mockResolvedValueOnce(response({ invoices: [invoice], links: next }))
      .mockResolvedValueOnce(response({ invoices: [invoice, second] }))
      .mockResolvedValueOnce(response({ invoice_items: [item], links: next }))
      .mockResolvedValueOnce(response({ invoice_items: [{ product: "Credit", amount: "-0.01" }] }))
      .mockResolvedValueOnce(
        response({
          invoice_items: [
            { ...item, amount: "0.19", duration: "0.2" },
            { ...item, amount: "0.01", duration: "1", duration_unit: "GB" },
          ],
        }),
      );
    expect(await billing.read(closed)).toEqual({
      provisional: false,
      charges: [{ currency: "USD", amount: "0.3" }],
      invoices: [
        { id: "INV-1", total: { currency: "USD", amount: "0.1" } },
        { id: "INV-2", total: { currency: "USD", amount: "0.2" } },
      ],
      services: [
        { name: "Droplets", amount: { currency: "USD", amount: "0.31" } },
        { name: "Credit", amount: { currency: "USD", amount: "-0.01" } },
      ],
      usage: [
        { name: "Droplets", unit: "Hours", value: "0.3" },
        { name: "Droplets", unit: "GB", value: "1" },
      ],
      costAccess: "available",
      invoiceAccess: "available",
      usageAccess: "available",
    });
    expect(h.safeFetch.mock.calls.map(([url]) => url)).toEqual([
      api + "/account",
      invoices + "?per_page=200&page=1",
      invoices + "?per_page=200&page=2",
      invoices + "/" + invoice.invoice_uuid + "?per_page=200&page=1",
      invoices + "/" + invoice.invoice_uuid + "?per_page=200&page=2",
      invoices + "/" + second.invoice_uuid + "?per_page=200&page=1",
    ]);
    for (const [, options] of h.safeFetch.mock.calls) {
      expect(options.maxRedirects).toBe(0);
      expect(options.headers.Authorization).toBe("Bearer " + token);
      expect(options.method ?? "GET").toBe("GET");
    }
  });

  it("rejects an unbounded invoice list without reporting a partial total", async () => {
    const billing = await connect();
    h.safeFetch.mockResolvedValue(response({ invoices: [invoice], links: next }));
    await expect(billing.read(closed)).rejects.toMatchObject({ statusCode: 502 });
    expect(h.safeFetch).toHaveBeenCalledTimes(51); // Account and 50 invoice pages.
  });

  it("discards partial totals when the next invoice page is denied", async () => {
    const billing = await connect();
    h.safeFetch
      .mockResolvedValueOnce(response({ invoices: [invoice], links: next }))
      .mockResolvedValueOnce(response({}, 403));
    expect(await billing.read(closed)).toEqual({
      provisional: false,
      charges: [],
      invoices: [],
      costAccess: "permission",
      invoiceAccess: "permission",
      usageAccess: "permission",
    });
    expect(h.safeFetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    [401, "permission"],
    [503, "unavailable"],
  ] as const)(
    "keeps invoice totals but drops partial item breakdowns on HTTP %s",
    async (status, usageAccess) => {
      const billing = await connect();
      h.safeFetch
        .mockResolvedValueOnce(response({ invoices: [invoice] }))
        .mockResolvedValueOnce(
          response({
            invoice_items: [{ product: "Spaces", amount: "0.1" }],
            links: next,
          }),
        )
        .mockResolvedValueOnce(response({}, status));
      const report = await billing.read(closed);
      expect(report).toMatchObject({
        charges: [{ currency: "USD", amount: "0.1" }],
        invoices: [{ id: "INV-1" }],
        costAccess: "available",
        invoiceAccess: "available",
        usageAccess,
      });
      expect(report.services).toBeUndefined();
      expect(report.usage).toBeUndefined();
    },
  );
});

describe("DigitalOcean API transport and connection verification", () => {
  it("uses the shared bounded transport without following credential-bearing redirects", async () => {
    const upstream = response({ message: `private details, ${token.slice(0, 12)}` }, 302);
    h.safeFetch.mockResolvedValue(upstream);
    await expect(digitaloceanRequest(token, "/domains")).rejects.toThrow("Request failed (302)");
    expect(upstream.json).not.toHaveBeenCalled();
    expect(h.safeFetch).toHaveBeenCalledExactlyOnceWith("https://api.digitalocean.com/v2/domains", {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeoutMs: 15_000,
      maxBodyBytes: 1_000_000,
      maxRedirects: 0,
    });
  });

  it("rejects paths escaping the DNS API without sending a token", async () => {
    await expect(digitaloceanRequest(token, "/domains/../../account")).rejects.toThrow(
      "Invalid DNS API path",
    );
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it("follows pagination even when a page is short, ignoring the upstream next URL", async () => {
    h.safeFetch
      .mockResolvedValueOnce(
        response({
          domains: [{ name: "a.example" }],
          links: { pages: { next: "http://127.0.0.1/steal" } },
        }),
      )
      .mockResolvedValueOnce(response({ domains: [{ name: "b.example" }], links: {} }));
    expect(await digitaloceanList(token, "/domains", "domains")).toEqual([
      { name: "a.example" },
      { name: "b.example" },
    ]);
    expect(h.safeFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.digitalocean.com/v2/domains?per_page=200&page=1",
      "https://api.digitalocean.com/v2/domains?per_page=200&page=2",
    ]);
  });

  it("bounds pagination instead of returning a partial zone", async () => {
    h.safeFetch.mockResolvedValue(response({ domains: [], links: { pages: { next: "more" } } }));
    await expect(digitaloceanList(token, "/domains", "domains")).rejects.toThrow(
      "Too many results",
    );
    expect(h.safeFetch).toHaveBeenCalledTimes(50);
  });

  it("verifies a DNS connection without account scope or DNS writes", async () => {
    h.safeFetch.mockResolvedValue(response({ domains: [] }));
    expect(
      await verifyCredentialValues(getCredentialProvider("digitalocean")!, {
        selector: null,
        publicFields: {},
        secrets: { apiToken: token },
      }),
    ).toEqual({ ok: true });
    expect(h.safeFetch).toHaveBeenCalledOnce();
    expect(h.safeFetch.mock.calls[0]![0]).toBe(
      "https://api.digitalocean.com/v2/domains?per_page=1",
    );
  });

  it.each([401, 403, 429, 503])(
    "returns a sanitized failed connection verdict for HTTP %s",
    async (status) => {
      const upstream = response({ message: `private details, ${token}` }, status);
      h.safeFetch.mockResolvedValue(upstream);
      const result = await verifyCredentialValues(getCredentialProvider("digitalocean")!, {
        selector: null,
        publicFields: {},
        secrets: { apiToken: token },
      });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(token);
      expect(JSON.stringify(result)).not.toContain("private details");
      expect(upstream.json).not.toHaveBeenCalled();
    },
  );
});
