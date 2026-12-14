import { afterEach, expect, it, vi } from "vitest";
import { cloudflareImports } from "../import";
import { cloudflareInventory } from "./inventory";

const account = "a".repeat(32);
afterEach(() => vi.unstubAllGlobals());

it("paginates in the selected account and omits Hyperdrive origins", async () => {
  const fetch = vi.fn(async (url: string) => {
    const id = new URL(url).searchParams.get("page");
    return Response.json({
      success: true,
      result_info: { total_pages: 2 },
      result: [{ id, name: "db", origin: { password: "secret" } }],
    });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await cloudflareInventory(account, "token", { kind: "Hyperdrive" })).toEqual({
    items: [
      { id: "1", name: "db" },
      { id: "2", name: "db" },
    ],
  });
  expect(fetch.mock.calls[1][0]).toContain("/accounts/" + account + "/hyperdrive/configs?");
});

it("excludes unrelated zones even if a token spans accounts", async () => {
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      success: true,
      result: [
        { account: { id: account }, name: "example.org", id: "one" },
        { account: { id: "other" }, name: "private.org", id: "two" },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  expect(await cloudflareInventory(account, "token", { kind: "Zone" })).toEqual({
    items: [{ id: "one", name: "example.org" }],
  });
  expect(new URL(fetch.mock.calls[0][0]).searchParams.get("account.id")).toBe(account);
});

it("shows script identities without returning arbitrary tags or bindings", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        success: true,
        result: [
          { id: "web", tags: ["private", "openship-site-123"], bindings: ["secret"] },
          { id: "other" },
          { id: "untagged", tag: "stable-id", tags: null },
        ],
      }),
    ),
  );
  expect((await cloudflareInventory(account, "token", { kind: "Worker" })).items).toEqual([
    { id: "web", name: "web", managed: true },
    { id: "other", name: "other", managed: false },
    { id: "stable-id", name: "untagged", managed: false },
  ]);
});

it("lists workflows without assuming that every owner is visible", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        success: true,
        result: [{ name: "unknown" }, { name: "known", script_name: "web" }],
      }),
    ),
  );
  const result = await cloudflareInventory(account, "token", { kind: "Workflow" });
  expect(result.items).toEqual([
    { id: "unknown", name: "unknown" },
    { id: "known", name: "known", worker: "web" },
  ]);
});

it("uses the same stable IDs across paginated account browsing and imports", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const page = new URL(url).searchParams.get("page");
      return Response.json({
        success: true,
        result_info: { total_pages: 2, total_count: 2 },
        result: [{ id: "web-" + page, tag: "id-" + page, tags: ["private", "openship-site-123"] }],
      });
    }),
  );
  const inventory = await cloudflareInventory(account, "token", { kind: "Worker" });
  const imported = await cloudflareImports(account, "token").list("worker");
  expect(inventory.items).toEqual([
    { id: "id-1", name: "web-1", managed: true },
    { id: "id-2", name: "web-2", managed: true },
  ]);
  expect(imported).toMatchObject(inventory.items);
  expect(JSON.stringify(imported)).not.toContain("private");
});

it("continues through full pages with a page size but no totals", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get("page"));
      return Response.json({
        success: true,
        result_info: { page, per_page: 1 },
        result: page <= 2 ? [{ id: "site-" + page }] : [],
      });
    }),
  );
  expect((await cloudflareInventory(account, "token", { kind: "Worker" })).items).toHaveLength(2);
});

it("rejects ambiguous Worker identities when inventory shifts between pages", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const page = new URL(url).searchParams.get("page");
      return Response.json({
        success: true,
        result_info: { total_pages: 2, total_count: 2 },
        result: [{ id: "web-" + page, tag: "same-id" }],
      });
    }),
  );
  await expect(cloudflareImports(account, "token").list("worker")).rejects.toThrow(/inventory/i);
});
