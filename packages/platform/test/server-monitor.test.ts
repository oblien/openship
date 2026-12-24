import { AppError } from "@repo/contracts";
import { expect, it, vi } from "vitest";
import { createAuthorization } from "../src/authorization";
import { createServerOperations, type ServerDependencies } from "../src/servers";
import { alice, authorizationFixture } from "./fixtures";

it("keeps the default host stream and opts into usage only after server read authorization", async () => {
  const state = authorizationFixture();
  state.members.set("org-a:alice", { id: "member-a", role: "owner" });
  state.servers.set("server-a", { organizationId: "org-a" });
  state.servers.set("server-b", { organizationId: "org-b" });
  const auth = createAuthorization(state);
  const ctx = await auth.resolveScope(alice, "org-a");
  const monitor = vi.fn(async () =>
    (async function* () {
      yield { event: "usage", data: "{}" };
    })(),
  );
  const operations = createServerOperations(auth, {
    collection: {},
    resources: {},
    installations: { monitor },
  } as unknown as ServerDependencies);
  const abort = new AbortController();
  await operations.openMonitor(ctx, "server-a", { signal: abort.signal });
  expect(monitor).toHaveBeenLastCalledWith(expect.anything(), "server-a", abort.signal, undefined);
  const live = await operations.openMonitor(ctx, "server-a", { format: "usage" });
  expect(monitor).toHaveBeenLastCalledWith(expect.anything(), "server-a", undefined, "usage");
  expect((await live.data[Symbol.asyncIterator]().next()).value?.event).toBe("usage");
  await expect(operations.openMonitor(ctx, "server-b", { format: "usage" })).rejects.toThrow();
  expect(monitor).toHaveBeenCalledTimes(2);
  await expect(
    operations.openMonitor(ctx, "server-a", { format: "invalid" as "usage" }),
  ).rejects.toThrow();
  expect(monitor).toHaveBeenCalledTimes(2);
});

it.each(["compute", "disk"] as const)("authorizes the shared %s operation on each tick and stops on abort", async format => {
  vi.useFakeTimers();
  try {
    const state = authorizationFixture();
    state.members.set("org-a:alice", { id: "member-a", role: "owner" });
    state.servers.set("server-a", { organizationId: "org-a" });
    state.servers.set("server-b", { organizationId: "org-b" });
    const auth = createAuthorization(state);
    const ctx = await auth.resolveScope(alice, "org-a");
    const reading = { measuredAt: new Date().toISOString(), partial: false, processes: [], projects: [] };
    const usageConsumers = vi.fn(async () => reading);
    const operations = createServerOperations(auth, { resources: { usageConsumers } } as unknown as ServerDependencies);
    const abort = new AbortController();
    await expect(operations.openMonitor(ctx, "server-b", { format })).rejects.toThrow();
    const stream = await operations.openMonitor(ctx, "server-a", { format, signal: abort.signal });
    expect(usageConsumers).not.toHaveBeenCalled();
    const iterator = stream.data[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ event: "consumers", data: JSON.stringify(reading) });
    expect(usageConsumers).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-a", scopeMode: "fixed" }), "server-a", { resource: format },
    );
    const next = iterator.next();
    const interval = format === "disk" ? 35_000 : 10_000;
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(usageConsumers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await next).done).toBe(false);
    const end = iterator.next();
    abort.abort();
    expect((await end).done).toBe(true);
    expect(usageConsumers).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("drops a reading if the viewer loses their role while the host is being sampled", async () => {
  const state = authorizationFixture();
  state.members.set("org-a:alice", { id: "member-a", role: "owner" });
  state.servers.set("server-a", { organizationId: "org-a" });
  const auth = createAuthorization(state);
  const ctx = await auth.resolveScope(alice, "org-a");
  const operations = createServerOperations(auth, {
    resources: {
      async usageConsumers() {
        state.members.set("org-a:alice", { id: "member-a", role: "member" });
        return { measuredAt: new Date().toISOString(), partial: false, projects: [], processes: [] };
      },
    },
  } as unknown as ServerDependencies);
  const stream = await operations.openMonitor(ctx, "server-a", { format: "compute" });
  expect((await stream.data[Symbol.asyncIterator]().next()).done).toBe(true);
});

it("ends an unavailable inventory stream with a safe retryable error", async () => {
  const state = authorizationFixture();
  state.members.set("org-a:alice", { id: "member-a", role: "owner" });
  state.servers.set("server-a", { organizationId: "org-a" });
  const auth = createAuthorization(state);
  const ctx = await auth.resolveScope(alice, "org-a");
  const usageConsumers = vi.fn().mockRejectedValue(new AppError("Unavailable", 503, "SERVER_USAGE_UNAVAILABLE"));
  const operations = createServerOperations(auth, { resources: { usageConsumers } } as unknown as ServerDependencies);
  const stream = await operations.openMonitor(ctx, "server-a", { format: "disk" });
  const iterator = stream.data[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toEqual({ event: "error", data: JSON.stringify({ error: "Unavailable" }) });
  expect((await iterator.next()).done).toBe(true);
  expect(usageConsumers).toHaveBeenCalledOnce();
});
