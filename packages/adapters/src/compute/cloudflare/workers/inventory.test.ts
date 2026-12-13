import { afterEach, expect, it, vi } from "vitest";
import { cloudflareInventory } from "./inventory";

const account = "a".repeat(32);
afterEach(() => vi.unstubAllGlobals());

it("paginates in the selected account and omits Hyperdrive origins", async () => {
  const fetch = vi.fn(async (url: string) => {
    const id = new URL(url).searchParams.get("page");
    return Response.json({ success: true, result_info: { total_pages: 2 },
      result: [{ id, name: "db", origin: { password: "secret" } }] });
  });
  vi.stubGlobal("fetch", fetch);
  expect(await cloudflareInventory(account, "token", { kind: "Hyperdrive" })).toEqual({
    items: [{ id: "1", name: "db" }, { id: "2", name: "db" }],
  });
  expect(fetch.mock.calls[1][0]).toContain("/accounts/" + account + "/hyperdrive/configs?");
});

it("excludes unrelated zones even if a token spans accounts", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ success: true, result: [
    { account: { id: account }, name: "example.org", id: "one" },
    { account: { id: "other" }, name: "private.org", id: "two" },
  ] }));
  vi.stubGlobal("fetch", fetch);
  expect(await cloudflareInventory(account, "token", { kind: "Zone" })).toEqual({
    items: [{ id: "one", name: "example.org" }],
  });
  expect(new URL(fetch.mock.calls[0][0]).searchParams.get("account.id")).toBe(account);
});

it("shows script identities without returning arbitrary tags or bindings", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ success: true, result: [
    { id: "web", tags: ["private", "openship-site-123"], bindings: ["secret"] }, { id: "other" },
  ] })));
  expect((await cloudflareInventory(account, "token", { kind: "Worker" })).items).toEqual([
    { id: "web", name: "web", managed: true }, { id: "other", name: "other", managed: false },
  ]);
});

it("lists workflows without assuming that every owner is visible", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ success: true, result: [
    { name: "unknown" }, { name: "known", script_name: "web" },
  ] })));
  const result = await cloudflareInventory(account, "token", { kind: "Workflow" });
  expect(result.items).toEqual([{ id: "unknown", name: "unknown" }, { id: "known", name: "known", worker: "web" }]);
});
