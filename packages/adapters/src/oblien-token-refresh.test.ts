import { afterEach, expect, it, vi } from "vitest";
import { Oblien } from "./oblien";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("renews expiring execution credentials once before concurrent requests, without replaying mutations", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response('{"success":true}', { headers: { "content-type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetcher);
  const refresh = vi.fn(async () => ({
    token: "renewed",
    expiresAt: new Date(Date.now() + 1800000).toISOString(),
  }));
  const client = new Oblien({
    token: "initial",
    tokenRefresh: { expiresAt: new Date(Date.now() + 120000).toISOString(), refresh },
  });
  await client._http.request({ method: "GET", path: "/first" });
  expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("Authorization")).toBe(
    "Bearer initial",
  );
  await vi.advanceTimersByTimeAsync(61000);
  await Promise.all([
    client._http.request({ method: "GET", path: "/read" }),
    client._http.request({ method: "POST", path: "/write", body: { once: true } }),
  ]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledTimes(3);
  for (const call of fetcher.mock.calls.slice(1))
    expect(new Headers(call[1]?.headers).get("Authorization")).toBe("Bearer renewed");
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST")).toHaveLength(1);
});

it("does not dispatch a mutation when credential renewal fails", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const client = new Oblien({
    token: "expired",
    tokenRefresh: {
      expiresAt: new Date(0).toISOString(),
      refresh: async () => {
        throw new Error("ownership could not be verified");
      },
    },
  });
  await expect(client._http.request({ method: "POST", path: "/write" })).rejects.toThrow(
    "ownership could not be verified",
  );
  expect(fetcher).not.toHaveBeenCalled();
});

it("renews a scoped client before the SDK captures the runtime identity", async () => {
  const refresh = vi.fn(async () => ({
    token: "renewed",
    expiresAt: new Date(Date.now() + 1800000).toISOString(),
  }));
  const client = new Oblien({
    token: "initial",
    tokenRefresh: { expiresAt: new Date(Date.now() + 30000).toISOString(), refresh },
  });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const path = new URL(input).pathname;
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer renewed");
    calls.push(path);
    if (path.endsWith("/token"))
      return Response.json({ token: "runtime", expires_at: new Date(Date.now() + 600000).toISOString() });
    return Response.json({ enabled: true });
  });
  const [first, second] = await Promise.all([client.vm("one").runtime(), client.vms.runtime("one")]);
  expect(first).toBe(second);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(calls).toEqual(["/v2/vms/one/runtime-api-access", "/v2/vms/one/runtime-api-access/token"]);
});

it("reacquires a runtime after renewal and leaves existing handles invalid", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const client = new Oblien({
    token: "initial",
    tokenRefresh: {
      expiresAt: new Date(start + 120000).toISOString(),
      refresh: async () => ({ token: "renewed", expiresAt: new Date(start + 1800000).toISOString() }),
    },
  });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    calls.push(new Headers(init.headers).get("authorization")!);
    if (new URL(input).pathname.endsWith("/token"))
      return Response.json({ token: "runtime", expires_at: new Date(start + 600000).toISOString() });
    return Response.json({ enabled: true });
  });
  const first = await client.vm("one").runtime();
  vi.setSystemTime(start + 90000);
  const next = await client.vm("one").runtime();
  expect(next).not.toBe(first);
  await expect(first.info()).rejects.toThrow(/credentials changed/i);
  await expect(first.forTarget("worker").info()).rejects.toThrow(/credentials changed/i);
  expect(calls).toEqual(["Bearer initial", "Bearer initial", "Bearer renewed", "Bearer renewed"]);
});

it("does not claim a runtime when namespace renewal is refused", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const refused = new Error("namespace no longer assigned");
  const client = new Oblien({
    token: "initial",
    tokenRefresh: { expiresAt: new Date(0).toISOString(), refresh: async () => { throw refused; } },
  });
  await expect(client.vm("one").runtime()).rejects.toBe(refused);
  expect(fetcher).not.toHaveBeenCalled();
});

it("discards a late renewal after an explicit identity change", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const client = new Oblien({
    token: "initial",
    tokenRefresh: {
      expiresAt: new Date(0).toISOString(),
      refresh: async () => {
        client.setToken("other");
        return { token: "renewed", expiresAt: new Date(Date.now() + 1800000).toISOString() };
      },
    },
  });
  await expect(client.vm("one").runtime()).rejects.toThrow(/credentials changed/i);
  expect(fetcher).not.toHaveBeenCalled();
});

it("reserves the selected account across token changes and restoration", async () => {
  const calls: Headers[] = [];
  vi.stubGlobal("fetch", async (_input: string | URL, init: RequestInit) => {
    calls.push(new Headers(init.headers));
    return Response.json({ success: true });
  });
  const client = new Oblien({ accountId: "42", clientId: "owner", clientSecret: "fixture" });
  const read = (sdk: Oblien) => sdk._http.request({
    method: "GET",
    path: "/vms",
    headers: { "x-oblien-account": "99", "X-Client-ID": "override", Authorization: "Bearer override" },
  });
  await read(client);
  client.setToken("scoped");
  await read(client);
  client.restoreAuth();
  await read(client);
  await read(new Oblien({ token: "tenant" }));
  expect(calls.map(headers => headers.get("X-Oblien-Account"))).toEqual(["42", "42", "42", null]);
  expect(calls.map(headers => headers.get("X-Client-ID"))).toEqual(["owner", null, "owner", null]);
  expect(calls.map(headers => headers.get("Authorization"))).toEqual([null, "Bearer scoped", null, "Bearer tenant"]);
});

it("renews once for asynchronous VM creation and keeps the selected account for metrics", async () => {
  const calls: RequestInit[] = [];
  vi.stubGlobal("fetch", async (_input: string | URL, init: RequestInit) => {
    calls.push(init);
    if (init.method === "POST") return Response.json({ success: true, vm: { id: "one" } });
    return new Response('data: {"cpuUsage":1}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const refresh = vi.fn(async () => ({
    token: "renewed",
    expiresAt: new Date(Date.now() + 1800000).toISOString(),
  }));
  const client = new Oblien({
    accountId: "42",
    token: "initial",
    tokenRefresh: { expiresAt: new Date(0).toISOString(), refresh },
  });
  const vm = await client.vms.create({ namespace: "tenant", wait_ready: false });
  expect(vm.id).toBe("one");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe("POST");
  expect(JSON.parse(String(calls[0]!.body))).toMatchObject({ namespace: "tenant", wait_ready: false });
  const metrics = client.streamWorkspaceMetrics(vm.id)[Symbol.asyncIterator]();
  try {
    expect((await metrics.next()).value).toEqual({ cpuUsage: 1 });
  } finally {
    await metrics.return?.();
  }
  expect(refresh).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    const headers = new Headers(call.headers);
    expect(headers.get("X-Oblien-Account")).toBe("42");
    expect(headers.get("Authorization")).toBe("Bearer renewed");
  }
});
