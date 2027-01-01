import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { withKeyedMutex } from "@repo/core";
import { Oblien } from "@repo/adapters";
import { issueWorkloadToken } from "@repo/platform/engine/lib/oblien-workload";
import { MemoryCacheStore } from "@repo/platform/engine/lib/cache-store/memory";

const h = vi.hoisted(() => ({
  cloud: true,
  serviceKey: "",
  serviceId: "a".repeat(32),
  provider: "https://provider.example",
  denied: false,
  mint: vi.fn(),
  remote: vi.fn(),
}));
const stores = new Map<string, MemoryCacheStore<unknown>>();
vi.mock("@repo/platform/engine/config/env", () => ({
  env: {
    get CLOUD_MODE() {
      return h.cloud;
    },
    get OBLIEN_API_URL() {
      return h.provider;
    },
    OBLIEN_TOKEN: "account",
    get OBLIEN_SERVICE_ID() {
      return h.serviceId;
    },
    get OBLIEN_SERVICE_TOKEN() {
      return h.serviceKey;
    },
    get OBLIEN_SERVICE_NAMESPACES() {
      return h.serviceKey ? new Set(["org-space"]) : undefined;
    },
  },
  runtimeTarget: {},
}));
vi.mock("@repo/db", () => ({ repos: {} }));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienClient: () => ({ tokens: { create: h.mint } }),
}));
vi.mock("@repo/platform/engine/lib/cloud-workspace-scope", () => ({
  cloudBillingOwner: async (org: string, space: string) => {
    if (h.denied) throw new Error("workspace access denied");
    return { namespace: `${org}-${space}`, workspaceId: space, workspace: { id: space } };
  },
}));
vi.mock("@repo/platform/engine/modules/billing/billing-oblien-quota", () => ({
  assertNamespaceHasQuota: async () => {},
}));
vi.mock("@repo/platform/engine/lib/provision-lock", () => ({
  createProvisionLock: (key: string) => ({
    run: (work: () => Promise<unknown>) => withKeyedMutex(key, work),
  }),
}));
vi.mock("@repo/platform/engine/lib/cache-store/index", () => ({
  cacheStore: async (name: string) => {
    if (!stores.has(name)) stores.set(name, new MemoryCacheStore({ sweepIntervalMs: 0 }));
    return stores.get(name)!;
  },
}));
vi.mock("@repo/platform/engine/lib/cloud/server-connection", () => ({
  remoteServerConnection: h.remote,
}));
const { getNamespaceClient, issueNamespaceToken } =
  await import("@repo/platform/engine/lib/openship-cloud");

beforeEach(() => {
  stores.clear();
  h.cloud = true;
  h.serviceKey = "";
  h.serviceId = "a".repeat(32);
  h.denied = false;
  h.provider = "https://provider.example";
  h.mint.mockReset().mockImplementation(async () => ({
    token: `token-${h.mint.mock.calls.length}`,
    expiresAt: new Date(Date.now() + 1800_000).toISOString(),
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shares internal token issuance across concurrent calls without bypassing workspace ownership", async () => {
  await Promise.all(Array.from({ length: 30 }, () => getNamespaceClient("org", "space")));
  expect(h.mint).toHaveBeenCalledTimes(1);
  h.denied = true;
  await expect(getNamespaceClient("org", "space")).rejects.toThrow("workspace access denied");
});

it("separates organizations, namespaces and provider destinations, and does not reuse externally issued tokens", async () => {
  await getNamespaceClient("org-a", "space");
  await getNamespaceClient("org-b", "space");
  await getNamespaceClient("org-a", "other");
  h.provider = "https://other.example";
  await getNamespaceClient("org-a", "space");
  expect(h.mint).toHaveBeenCalledTimes(4);
  await issueNamespaceToken("org-a", "space");
  await issueNamespaceToken("org-a", "space");
  expect(h.mint).toHaveBeenCalledTimes(6);
});

it("renews expiring credentials once across concurrent clients", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetcher);
  const clients = await Promise.all([
    getNamespaceClient("org", "space"),
    getNamespaceClient("org", "space"),
  ]);
  vi.setSystemTime(Date.now() + 1741_000);
  await Promise.all(
    clients.map(({ client }) => client._http.request({ method: "GET", path: "/vms" })),
  );
  expect(h.mint).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls).toHaveLength(2);
});

it("evicts rejected credentials without replaying a mutation", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ code: "token_revoked" }, { status: 401 }))
    .mockImplementation(async () => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetcher);
  const { client } = await getNamespaceClient("org", "space");
  await expect(client._http.request({ method: "POST", path: "/vms" })).rejects.toMatchObject({
    status: 401,
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const next = await getNamespaceClient("org", "space");
  await next.client._http.request({ method: "GET", path: "/vms" });
  expect(h.mint).toHaveBeenCalledTimes(2);
  expect(new Headers(fetcher.mock.calls[1]![1].headers).get("authorization")).toBe(
    "Bearer token-2",
  );
});

it("replaces a shared token rejected by a real metrics stream on explicit reconnect", async () => {
  const authorizations: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    if (authorizations.length === 1) {
      response.writeHead(401);
      response.end();
    } else {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"cpuUsage":7}\n\n');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    h.provider = `http://127.0.0.1:${address.port}`;
    const first = await getNamespaceClient("org", "space");
    await expect(
      first.client.streamWorkspaceMetrics("owned")[Symbol.asyncIterator]().next(),
    ).rejects.toThrow("Live resource usage is unavailable");
    expect(authorizations).toEqual(["Bearer token-1"]);
    expect(h.mint).toHaveBeenCalledTimes(1);
    const next = await getNamespaceClient("org", "space");
    for await (const sample of next.client.streamWorkspaceMetrics("owned")) {
      expect(sample).toEqual({ cpuUsage: 7 });
      break;
    }
    expect(authorizations).toEqual(["Bearer token-1", "Bearer token-2"]);
    expect(h.mint).toHaveBeenCalledTimes(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("does not evict a renewed token when an older request returns a late 401", async () => {
  vi.useFakeTimers();
  let rejectOld!: (response: Response) => void;
  const oldResponse = new Promise<Response>((resolve) => {
    rejectOld = resolve;
  });
  const fetcher = vi
    .fn()
    .mockImplementationOnce(() => oldResponse)
    .mockImplementation(async () => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetcher);
  const { client } = await getNamespaceClient("org", "space");
  const old = client._http.request({ method: "POST", path: "/vms" }).catch((error) => error);
  vi.setSystemTime(Date.now() + 1741_000);
  await client._http.request({ method: "GET", path: "/vms" });
  rejectOld(Response.json({ code: "token_revoked" }, { status: 401 }));
  expect(await old).toMatchObject({ status: 401 });
  await getNamespaceClient("org", "space");
  expect(h.mint).toHaveBeenCalledTimes(2);
});

it("does not poison subsequent requests when issuance fails", async () => {
  h.mint.mockRejectedValueOnce(new Error("temporarily unavailable"));
  await expect(getNamespaceClient("org", "space")).rejects.toThrow("temporarily unavailable");
  await getNamespaceClient("org", "space");
  expect(h.mint).toHaveBeenCalledTimes(2);
});

it("keeps linked desktop credentials scoped to fresh remote connection authorization", async () => {
  h.cloud = false;
  h.remote.mockResolvedValue({
    token: "remote",
    namespace: "ns",
    providerApiUrl: h.provider,
    expiresAt: new Date(Date.now() + 1800_000).toISOString(),
  });
  await getNamespaceClient("org", "space");
  await getNamespaceClient("org", "space");
  expect(h.remote).toHaveBeenCalledTimes(2);
  expect(h.mint).not.toHaveBeenCalled();
});

function enableService() {
  h.provider = "https://api.oblien.com/v2";
  h.serviceKey = "obl_v2_" + "b".repeat(96);
}

function childGrant() {
  return {
    success: true,
    scope: "namespace",
    token: "child",
    ttl: 900,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  };
}

it("isolates owner and service caches and renews once per service ID and key", async () => {
  h.provider = "https://api.oblien.com/v2";
  await getNamespaceClient("org", "space");
  enableService();
  const exchange = vi.fn(async (url: string, init: RequestInit) => {
    expect(String(url)).toBe(h.provider + "/service-accounts/" + h.serviceId + "/tokens");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + h.serviceKey);
    expect(JSON.parse(String(init.body))).toEqual({ namespace: "org-space", ttl: 1800 });
    return Response.json(childGrant());
  });
  vi.stubGlobal("fetch", exchange);
  await Promise.all(Array.from({ length: 30 }, () => getNamespaceClient("org", "space")));
  expect(exchange).toHaveBeenCalledTimes(1);
  h.serviceKey = "obl_v2_" + "c".repeat(96);
  await getNamespaceClient("org", "space");
  h.serviceId = "d".repeat(32);
  await getNamespaceClient("org", "space");
  expect(exchange).toHaveBeenCalledTimes(3);
  expect(h.mint).toHaveBeenCalledTimes(1);
  await getNamespaceClient("org", "space-2");
  expect(h.mint).toHaveBeenLastCalledWith({
    scope: "namespace",
    namespace: "org-space-2",
    ttl: 1800,
  });
  h.denied = true;
  await expect(getNamespaceClient("org", "space")).rejects.toThrow("workspace access denied");
  expect(exchange).toHaveBeenCalledTimes(3);
});

it("propagates service denial without retrying as the billing owner", async () => {
  enableService();
  const exchange = vi.fn(async () =>
    Response.json({ success: false, code: "scope_denied" }, { status: 403 }),
  );
  vi.stubGlobal("fetch", exchange);
  await expect(issueNamespaceToken("org", "space")).rejects.toMatchObject({
    code: "CLOUD_TOKEN_UNAVAILABLE",
  });
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(h.mint).not.toHaveBeenCalled();
});

it.each([
  { scope: "account" },
  { namespace: "wrong" },
  { success: false },
  { ttl: 1801 },
  { expiresAt: "invalid" },
  { expiresAt: "2001-01-01" },
  { expiresAt: "2100-01-01" },
  { token: "" },
  { token: "account" },
  { token: "obl_v2_" + "b".repeat(96) },
])("rejects malformed or overprivileged service grants", async (bad) => {
  enableService();
  vi.stubGlobal("fetch", async () => Response.json({ ...childGrant(), ...bad }));
  // The SDK adapter rejects a negative success flag before the grant reaches the issuer.
  const code = "success" in bad ? "OBLIEN_REQUEST_FAILED" : "CLOUD_TOKEN_UNAVAILABLE";
  await expect(issueNamespaceToken("org", "space")).rejects.toMatchObject({ code });
  expect(h.mint).not.toHaveBeenCalled();
});

it("passes the service credential to the bounded metrics transport and accepts a shorter grant", async () => {
  enableService();
  const exchange = vi.fn(async () => ({
    ...childGrant(),
    ttl: 30,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }));
  const result = await issueWorkloadToken("org-space", 60, (options) => {
    expect(options.token).toBe(h.serviceKey);
    const client = new Oblien(options);
    client._http.request = exchange as typeof client._http.request;
    return client;
  });
  expect(result.token).toBe("child");
  expect(exchange).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "POST",
      body: { namespace: "org-space", ttl: 60 },
    }),
  );
  expect(h.mint).not.toHaveBeenCalled();
});

it("never maps a noncanonical namespace back to the owner", async () => {
  enableService();
  await expect(issueWorkloadToken("ORG-space", 60)).rejects.toThrow("Invalid Cloud namespace");
  expect(h.mint).not.toHaveBeenCalled();
});

it("uses only the child for VM requests and stops on a revoked service at refresh", async () => {
  vi.useFakeTimers();
  enableService();
  let requests = 0;
  let exchanges = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const authorization = new Headers(init.headers).get("authorization");
    if (new URL(url).pathname.endsWith("/tokens")) {
      expect(authorization).toBe("Bearer " + h.serviceKey);
      if (++exchanges > 1) return Response.json({ code: "access_revoked" }, { status: 403 });
      return Response.json(childGrant());
    }
    expect(authorization).toBe("Bearer child");
    requests++;
    return Response.json({ success: true, vms: [] });
  });
  const { client } = await getNamespaceClient("org", "space");
  await client.vms.list({ namespace: "org-space" });
  vi.setSystemTime(Date.now() + 850_000);
  await expect(client.vms.list({ namespace: "org-space" })).rejects.toThrow();
  expect(exchanges).toBe(2);
  expect(requests).toBe(1);
  expect(h.mint).not.toHaveBeenCalled();
});
