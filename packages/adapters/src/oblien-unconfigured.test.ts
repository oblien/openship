import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudInfraProvider } from "./infra/cloud";
import { createPlatform, type PlatformConfig } from "./platform";

beforeEach(() => {
  vi.stubEnv("OBLIEN_CLIENT_ID", "");
  vi.stubEnv("OBLIEN_CLIENT_SECRET", "");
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

it("requires complete credentials and never substitutes the owner for a managed server", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const input of [{ cloudClientId: "owner" }, { cloudClientSecret: "fixture" }, { cloudToken: "" }])
    await expect(createPlatform({ target: "cloud", ...input })).rejects.toThrow();
  await expect(createPlatform({
    target: "cloud",
    cloudClientId: "owner",
    cloudClientSecret: "fixture",
    cloudServer: { workspaceId: "one" } as PlatformConfig["cloudServer"],
    cloudNamespace: "tenant",
  })).rejects.toThrow("organization-scoped credentials");
  expect(fetcher).not.toHaveBeenCalled();
});

it("still uses a complete owner pair only on the configured control plane", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetcher);
  const platform = await createPlatform({ target: "cloud", cloudClientId: "owner", cloudClientSecret: "fixture" });
  if (!(platform.routing instanceof CloudInfraProvider)) throw new Error("Missing Cloud routing provider");
  await platform.routing.getQuota();
  expect(fetcher).toHaveBeenCalledOnce();
  const headers = new Headers(fetcher.mock.calls[0]![1].headers);
  expect(headers.get("X-Client-ID")).toBe("owner");
  expect(headers.get("X-Client-Secret")).toBe("fixture");
  expect(headers.has("Authorization")).toBe(false);
});

it("never fills a partial configured credential pair from the environment", async () => {
  vi.stubEnv("OBLIEN_CLIENT_ID", "environment");
  vi.stubEnv("OBLIEN_CLIENT_SECRET", "environment-secret");
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetcher);
  for (const input of [{ cloudClientId: "owner" }, { cloudClientSecret: "fixture" }])
    await expect(createPlatform({ target: "cloud", ...input })).rejects.toThrow("both client ID and client secret");
  expect(fetcher).not.toHaveBeenCalled();
  for (const input of [{}, { cloudClientId: "owner", cloudClientSecret: "fixture" }]) {
    const platform = await createPlatform({ target: "cloud", ...input });
    if (!(platform.routing instanceof CloudInfraProvider)) throw new Error("Missing Cloud routing provider");
    await platform.routing.getQuota();
  }
  expect(fetcher.mock.calls.map(([, init]) => {
    const headers = new Headers(init.headers);
    return [headers.get("X-Client-ID"), headers.get("X-Client-Secret")];
  })).toEqual([["environment", "environment-secret"], ["owner", "fixture"]]);
});
