import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Deleting a server must close its open incidents BEFORE the row goes: the FK on
 * `service_incident.server_id` is `ON DELETE SET NULL`, so afterwards nothing ties
 * an open `server_unreachable` row to the box and no health sweep can resolve it —
 * the Monitoring badge then counts it forever.
 */
const h = vi.hoisted(() => {
  // The engine config refuses to load without INTERNAL_TOKEN outside desktop mode.
  process.env.INTERNAL_TOKEN ??= "test-internal-token-0123456789abcdef";
  const calls: string[] = [];
  return {
    calls,
    resolveOpenForServer: vi.fn(async (_id: string) => {
      calls.push("resolveIncidents");
      return 1;
    }),
    deleteServer: vi.fn(async (_id: string) => {
      calls.push("deleteServer");
    }),
    diagnosticsError: vi.fn(),
  };
});

vi.mock("@repo/db", () => ({
  repos: {
    server: {
      getInOrganization: vi.fn(async (id: string) => ({
        id,
        name: "box-1",
        sshHost: "10.0.0.1",
        purpose: "deployment",
        workspaceId: null,
        isLocal: false,
      })),
      delete: h.deleteServer,
    },
    ingress: { byServer: vi.fn(async () => null) },
    serverCluster: { membership: vi.fn(async () => null) },
    project: { listActiveByServer: vi.fn(async () => []) },
    serviceIncident: { resolveOpenForServer: h.resolveOpenForServer },
    resourceGrant: { deleteForResource: vi.fn(async () => 0) },
  },
}));
vi.mock("@repo/core/diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/core/diagnostics")>()),
  diagnostics: { error: h.diagnosticsError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../lib/authorization", () => ({
  authorization: { authorize: vi.fn(async () => undefined) },
}));
vi.mock("../../lib/server-inventory-lock", () => ({
  withServerInventoryLock: (_org: string, work: () => unknown) => work(),
}));
vi.mock("../projects/project-teardown", () => ({ teardownProject: vi.fn() }));
vi.mock("../../lib/audit-emitter", () => ({
  audit: { recordAsync: vi.fn() },
  operationAuditContext: vi.fn(() => ({})),
}));
vi.mock("../../lib/ssh-manager", () => ({ sshManager: { invalidate: vi.fn() } }));
vi.mock("../../lib/openresty-paths", () => ({
  invalidateOpenRestyPaths: vi.fn(async () => undefined),
}));
vi.mock("../../lib/host-capacity", () => ({
  getHostCapacity: vi.fn(),
  invalidateHostCapacity: vi.fn(async () => undefined),
}));

const ctx = { organizationId: "org-1", userId: "user-1" } as never;

describe("server deletion", () => {
  let remove: typeof import("./server.operations").serverDependencies.resources.remove;
  // The real module graph is large; load it once, outside the per-test timeout.
  beforeAll(async () => {
    remove = (await import("./server.operations")).serverDependencies.resources.remove;
  }, 60_000);

  beforeEach(() => {
    h.calls.length = 0;
    vi.clearAllMocks();
  });

  it("resolves the server's open incidents before deleting the row", async () => {
    const result = await remove(ctx, "srv-1", {});

    expect(result).toMatchObject({ ok: true, serverRemoved: true });
    expect(h.resolveOpenForServer).toHaveBeenCalledWith("srv-1");
    expect(h.calls).toEqual(["resolveIncidents", "deleteServer"]);
  });

  it("still deletes the server when incident cleanup fails", async () => {
    h.resolveOpenForServer.mockRejectedValueOnce(new Error("db down"));
    const result = await remove(ctx, "srv-1", {});

    expect(result).toMatchObject({ ok: true, serverRemoved: true });
    expect(h.deleteServer).toHaveBeenCalledWith("srv-1");
    expect(h.diagnosticsError).toHaveBeenCalledWith(
      "platform/engine/modules/system/server.operations",
      "[server.delete] incident cleanup failed:",
      expect.any(Error),
    );
  });
});
