import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudInfraProvider } from "./infra/cloud";
import { createPlatform, type PlatformConfig } from "./platform";

beforeEach(() => {
  vi.stubEnv("OBLIEN_TOKEN", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("starts unbound Cloud without credentials and refuses provider access locally", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const domainRoutes = vi.fn();
  const platform = await createPlatform({
    target: "cloud",
    cloudNamespace: "tenant",
    cloudAdminProxy: { domainRoutes },
  });
  expect(platform.runtime.name).toBe("unbound");
  expect(platform.executor).toBeNull();
  expect(platform.system).toBeNull();
  expect(platform.localHost).toBe(false);
  const infra = platform.routing;
  if (!(infra instanceof CloudInfraProvider)) throw new Error("Missing Cloud routing provider");
  for (const call of [
    () => infra.getQuota(),
    () => infra.checkSlug("fixture"),
    () => infra.listProjectRouteHostnames(),
    () => platform.ssl.verifyCert("fixture.example"),
    () => infra.removeProjectRoute("fixture.example"),
  ]) await expect(call()).rejects.toMatchObject({ code: "CLOUD_NOT_CONFIGURED", statusCode: 503 });
  expect(domainRoutes).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it("never substitutes a control-plane token for a managed server", async () => {
  vi.stubEnv("OBLIEN_TOKEN", "environment");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await expect(createPlatform({
    target: "cloud",
    cloudOwnerToken: "owner",
    cloudServer: { workspaceId: "one" } as PlatformConfig["cloudServer"],
    cloudNamespace: "tenant",
  })).rejects.toThrow("organization-scoped credentials");
  await expect(createPlatform({ target: "cloud", cloudToken: "" })).rejects.toThrow();
  const platform = await createPlatform({ target: "cloud", cloudNamespace: "tenant", cloudOwnerToken: "owner" });
  if (!(platform.routing instanceof CloudInfraProvider)) throw new Error("Missing Cloud routing provider");
  await expect(platform.routing.getQuota()).rejects.toMatchObject({ code: "CLOUD_NOT_CONFIGURED" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("uses the supplied token and never combines a namespace with owner credentials", async () => {
  vi.stubEnv("OBLIEN_TOKEN", "environment");
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetcher);
  for (const input of [{}, { cloudOwnerToken: "owner" }, { cloudOwnerToken: "owner", cloudToken: "namespace" }]) {
    const platform = await createPlatform({ target: "cloud", ...input });
    if (!(platform.routing instanceof CloudInfraProvider)) throw new Error("Missing Cloud routing provider");
    await platform.routing.getQuota();
  }
  expect(fetcher.mock.calls.map(([, init]) => new Headers(init.headers).get("Authorization")))
    .toEqual(["Bearer environment", "Bearer owner", "Bearer namespace"]);
});

it("rejects a client pair passed by an untyped caller", async () => {
  const { Oblien } = await import("./oblien");
  expect(() => Reflect.construct(Oblien, [{ clientId: "old", clientSecret: "old" }])).toThrow(/token/);
});
