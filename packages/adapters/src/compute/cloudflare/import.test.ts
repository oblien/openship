import { afterEach, expect, it, vi } from "vitest";
import { cloudflareImports } from "./import";

afterEach(() => vi.restoreAllMocks());
const driver = cloudflareImports("a".repeat(32), "test-token");
const sensitive = "fixture-never-save";

it("uses the Pages limit, follows pagination and only retains production variable names", async () => {
  const pages = {
    name: "shop",
    id: "p2",
    subdomain: "shop.pages.dev",
    domains: ["shop.example.com", "shop.pages.dev"],
    production_branch: "main",
    canonical_deployment: { id: "prod-1", latest_stage: { status: "success" } },
    deployment_configs: {
      production: { env_vars: { TOKEN: { type: "plain_text", value: sensitive } } },
    },
  };
  const calls: number[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    expect(options?.method ?? "GET").toBe("GET");
    const { pathname, searchParams } = new URL(String(url));
    if (pathname.endsWith("/pages/projects/shop"))
      return Response.json({ success: true, result: pages });
    expect(searchParams.get("per_page")).toBe("10");
    const page = Number(searchParams.get("page"));
    calls.push(page);
    return Response.json({
      success: true,
      result: page === 1 ? [{ id: "p1", name: "team" }] : [pages],
      result_info: { per_page: 1, page, total_pages: 2 },
    });
  });
  const items = await driver.list("pages");
  const review = await driver.inspect("pages", items[1]!);
  expect(calls).toEqual([1, 2]);
  expect(review).toMatchObject({
    variables: ["TOKEN"],
    domains: ["shop.example.com", "shop.pages.dev"],
    status: "success",
    releases: [{ id: "prod-1", detail: "main" }],
  });
  expect(JSON.stringify({ items, review })).not.toContain(sensitive);
});

it("handles older unpaginated Workers lists and separately denied read permissions", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname.endsWith("/workers/scripts"))
      return Response.json({
        success: true,
        result_info: { count: 1 },
        result: [{ id: "site", tag: "stable", has_assets: true }],
      });
    if (pathname.endsWith("/subdomain"))
      return Response.json({ success: true, result: { enabled: false } });
    return Response.json({ success: false, errors: [{ message: sensitive }] }, { status: 403 });
  });
  const items = await driver.list("worker");
  expect(request).toHaveBeenCalledTimes(1);
  const review = await driver.inspect("worker", items[0]!);
  expect(review).toMatchObject({
    id: "stable",
    name: "site",
    detail: "Worker with static assets",
    domains: [],
    variables: [],
  });
  expect(review.warnings).toHaveLength(3);
  expect(JSON.stringify(review)).not.toContain(sensitive);
});
it("offers only earlier successful production builds for Pages rollbacks", async () => {
  const target = {
    name: "shop",
    id: "p1",
    status: "success",
    revision: "live",
    syncedAt: "now",
    provider: "cloudflare" as const,
    kind: "pages" as const,
    identity: "key",
    credentialId: "cf",
    domains: [],
    variables: [],
    components: [],
    releases: [],
    consoleUrl: "",
    warnings: [],
  };
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const version = { environment: "production", latest_stage: { status: "success" } };
    const result =
      init?.method === "POST"
        ? {}
        : [
            { ...version, id: "live" },
            { ...version, id: "preview", environment: "preview" },
            { ...version, id: "broken", latest_stage: { status: "failure" } },
            { ...version, id: "stable" },
          ];
    return Response.json({ success: true, result });
  });
  const [op] = await driver.operations!(target);
  expect(op?.control.choices?.map((v) => v.id)).toEqual(["stable"]);
  await op!.apply("stable", "key");
  expect(String(send.mock.calls.at(-1)?.[0])).toMatch(
    /\/pages\/projects\/shop\/deployments\/stable\/rollback$/,
  );
  expect(send.mock.calls.at(-1)?.[1]?.method).toBe("POST");
});
