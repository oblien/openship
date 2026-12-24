import type { LogEntry } from "@repo/adapters";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which container "the project's logs" mean.
 *
 * `deployment.container_id` holds ONE service's container, written by the compose
 * deploy loop — and that loop walks services in dependency order, so for an app
 * that `dependsOn` postgres the column named POSTGRES. Project logs therefore
 * streamed the database while the app served traffic (#498), and no migration can
 * fix the rows already written that way.
 *
 * So the id is resolved LIVE from the host through the shared service matcher,
 * against the PRIMARY service — the one the access URL points at. Colocated in
 * `src/` deliberately: `apps/api/tsconfig.json` includes only `src/**`, so a test
 * under `test/**` is never typechecked and its fixtures can drift from the real
 * shapes.
 */

const h = vi.hoisted(() => ({
  containerId: "cid-db" as string | null,
  activeDeploymentId: "dep_1" as string,
  deploymentMeta: {} as Record<string, unknown>,
  deploymentOwner: { projectId: "proj_1", organizationId: "org_1" },
  services: [] as Array<{ id: string; name: string; enabled: boolean; exposed: boolean }>,
  serviceRows: [] as Array<{ id: string; serviceId: string; containerId: string | null }>,
  live: [] as Array<{ id: string; names: string[]; state: string; labels: Record<string, string> }>,
  logTargets: [] as string[],
  logTail: undefined as number | undefined,
  buildSession: null as { logs: LogEntry[] } | null,
  healed: [] as Array<{ rowId: string; containerId: string }>,
  listByProjectCalls: 0,
  listByDeploymentCalls: 0,
  stream: vi.fn(), dispose: vi.fn(), stop: vi.fn(),
  roleContainers: [] as Array<{ role: string; replica: number; containerId: string }>,
}));

vi.mock("@repo/db", async (original) => ({
  ...await original<Record<string, unknown>>(),
  repos: {
    project: {
      findById: async () => ({
        id: "proj_1",
        slug: "stack",
        organizationId: "org_1",
        activeDeploymentId: h.activeDeploymentId,
      }),
    },
    deployment: {
      findById: async () => ({
        id: "dep_1",
        ...h.deploymentOwner,
        containerId: h.containerId,
        status: "ready",
        roleContainers: h.roleContainers,
        meta: { deployTarget: "server", serverId: "srv_1", ...h.deploymentMeta },
      }),
      findBuildSessionByDeploymentId: async () => h.buildSession,
    },
    service: {
      listByProject: async () => {
        h.listByProjectCalls += 1;
        return h.services;
      },
      listByDeployment: async () => {
        h.listByDeploymentCalls += 1;
        return h.serviceRows;
      },
      updateServiceDeployment: async (rowId: string, patch: { containerId?: string }) => {
        if (patch.containerId) h.healed.push({ rowId, containerId: patch.containerId });
      },
    },
    domain: { listByProject: async () => [] },
  },
}));

// The seam: a runtime that can enumerate the host's containers. The real matcher
// (services/live-state) runs against it unmocked — the label tiers are the thing
// under test as much as the picker is.
vi.mock("@repo/platform/engine/lib/deployment-runtime", () => ({
  withDeploymentRuntime: async (_dep: unknown, fn: (runtime: unknown) => Promise<unknown>) =>
    fn({
      supports: (cap: string) => cap === "hostContainerQuery",
      listAllContainers: async () => h.live,
      getRuntimeLogs: async (id: string, tail?: number) => {
        h.logTail = tail;
        h.logTargets.push(id);
        return [];
      },
    }),
  resolveDeploymentRuntimeForRead: async () => {
    return { serverId: "srv_1", runtime: {
      supports: (cap: string) => cap === "hostContainerQuery",
      listAllContainers: async () => h.live,
      streamRuntimeLogs: h.stream,
    } };
  },
  disposeRuntime: h.dispose,
  deploymentContainerIds: async () => [],
  withDeploymentPlatform: async () => {
    throw new Error("not used by getRuntimeLogs");
  },
}));

vi.mock("@repo/adapters", async (original) => ({
  ...await original<Record<string, unknown>>(),
  checkEdge: async () => ({ healthy: true, message: "" }),
  edgeProxy: async () => null,
  isRuntimeNotFoundError: () => false,
}));

const { getRuntimeLogs, streamRuntimeLogs } = await import("@repo/platform/engine/modules/projects/project-runtime.service");
const { getDeploymentLogs } = await import("@repo/platform/engine/modules/deployments/deployment.service");

/** `openship.service` carries the service NAME, not its id — see live-state's
 *  label tier. */
const container = (serviceName: string, id: string) => ({
  id,
  names: [`/openship-stack-${serviceName}`],
  state: "running",
  labels: { "openship.project": "proj_1", "openship.service": serviceName },
});

describe("project role logs (#1282)", () => {
  it("reads the selected replica without resolving the application or another service", async () => {
    h.roleContainers = [
      { role: "queue", replica: 1, containerId: "cid-queue-1" },
      { role: "queue", replica: 2, containerId: "cid-queue-2" },
    ];
    await getRuntimeLogs("proj_1", "org_1", 50, {
      role: "queue",
      replica: 2,
      deploymentId: "dep_1",
    });
    expect(h.logTargets).toEqual(["cid-queue-2"]);
    expect(h.listByProjectCalls).toBe(0);
    expect(h.listByDeploymentCalls).toBe(0);
  });

  it("streams the same replica and disposes its runtime exactly once on close", async () => {
    h.roleContainers = [{ role: "scheduler", replica: 1, containerId: "cid-scheduler" }];
    const stream = await streamRuntimeLogs("proj_1", "org_1", () => {}, {
      role: "scheduler",
      replica: 1,
      deploymentId: "dep_1",
      tail: 5,
    });
    expect(h.stream).toHaveBeenCalledWith("cid-scheduler", expect.any(Function), { tail: 5 });
    stream.cleanup();
    stream.cleanup();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    { role: "queue", replica: 99, deploymentId: "dep_1" },
    { role: "queue", replica: 1, deploymentId: "dep_retired" },
  ])("refuses stale or unknown replicas before opening a log source: %j", async (input) => {
    h.roleContainers = [{ role: "queue", replica: 1, containerId: "cid-queue" }];
    await expect(getRuntimeLogs("proj_1", "org_1", 5, input)).rejects.toThrow();
    await expect(streamRuntimeLogs("proj_1", "org_1", () => {}, input)).rejects.toThrow();
    expect(h.logTargets).toEqual([]);
    expect(h.stream).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  h.containerId = "cid-db";
  h.activeDeploymentId = "dep_1";
  h.deploymentMeta = {};
  h.deploymentOwner = { projectId: "proj_1", organizationId: "org_1" };
  h.services = [];
  h.serviceRows = [];
  h.live = [];
  h.logTargets = [];
  h.logTail = undefined;
  h.buildSession = null;
  h.healed = [];
  h.roleContainers = [];
  h.listByProjectCalls = 0;
  h.listByDeploymentCalls = 0;
  h.stream.mockReset().mockResolvedValue(h.stop);
  h.stop.mockReset();
  h.dispose.mockReset();
});

describe("deployment log snapshots", () => {
  const entry = (message: string): LogEntry => ({
    message,
    timestamp: "2026-01-01T00:00:00Z",
    level: "warn",
    serviceName: "web",
  });

  it("returns the last requested lines in order and keeps full history when omitted", async () => {
    const logs = ["one", "two", "three", "four", "five"].map(entry);
    h.buildSession = { logs };
    expect(await getDeploymentLogs("dep_1", "org_1", 2)).toEqual([entry("four"), entry("five")]);
    expect(await getDeploymentLogs("dep_1", "org_1")).toHaveLength(5);
    expect(h.logTargets).toEqual([]);
  });

  it("cuts only the first retained message and counts a final newline as a terminator", async () => {
    h.buildSession = { logs: [entry("one\r\ntwo\r\nthree\r\n"), entry("four\n")] };
    expect(await getDeploymentLogs("dep_1", "org_1", 3)).toEqual([
      entry("two\r\nthree\r\n"),
      entry("four\n"),
    ]);
    expect(await getDeploymentLogs("dep_1", "org_1", 10)).toEqual([
      entry("one\r\ntwo\r\nthree\r\n"),
      entry("four\n"),
    ]);
  });

  it("counts blank lines and an unterminated final line", async () => {
    h.buildSession = { logs: [entry("one\n\nthree"), entry("")] };
    expect(await getDeploymentLogs("dep_1", "org_1", 3)).toEqual([entry("\nthree"), entry("")]);
  });

  it("keeps an empty stored snapshot without querying the container", async () => {
    h.buildSession = { logs: [] };
    expect(await getDeploymentLogs("dep_1", "org_1", 2)).toEqual([]);
    expect(h.logTargets).toEqual([]);
  });

  it("uses the instance log for adopted deployments even with a saved session", async () => {
    vi.stubEnv("OPENSHIP_INSTANCE_LOG", "");
    try {
      h.deploymentMeta = { adopt: true };
      h.buildSession = { logs: [entry("unused")] };
      expect(await getDeploymentLogs("dep_1", "org_1", 1)).toEqual([]);
      expect(h.logTargets).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("project logs target the primary service, not the recorded database", () => {
  it.each([
    { deployTarget: "server", runtimeMode: "docker", framework: "docker", serviceDeploymentMode: "single" },
    { deployTarget: "server", runtimeMode: "docker", framework: "docker" },
    { deployTarget: "cloud", runtimeMode: "docker", framework: "docker" },
    { deployTarget: "server", runtimeMode: "bare", framework: "nestjs" },
  ])("keeps application logs after adding a companion service: %j", async (meta) => {
    h.deploymentMeta = meta;
    h.containerId = "cid-nestjs";
    h.services = [{ id: "svc_redis", name: "redis", enabled: true, exposed: false }];
    h.serviceRows = [{ id: "row_redis", serviceId: "svc_redis", containerId: "cid-redis" }];
    h.live = [container("redis", "cid-redis")];

    await getRuntimeLogs("proj_1", "org_1", 50);
    const stream = await streamRuntimeLogs("proj_1", "org_1", () => {}, { tail: 5 });

    expect(h.logTargets).toEqual(["cid-nestjs"]);
    expect(h.stream).toHaveBeenCalledWith("cid-nestjs", expect.any(Function), { tail: 5 });
    expect(h.healed).toEqual([]);
    stream.cleanup();
  });

  it("keeps a historical application's logs after its project gains services", async () => {
    h.containerId = "cid-old-app";
    h.activeDeploymentId = "dep_new";
    h.services = [{ id: "svc_redis", name: "redis", enabled: true, exposed: false }];
    h.serviceRows = [{ id: "row_redis", serviceId: "svc_redis", containerId: "cid-redis" }];
    h.live = [container("redis", "cid-new-redis")];

    await getDeploymentLogs("dep_1", "org_1");

    expect(h.logTargets).toEqual(["cid-old-app"]);
    expect(h.healed).toEqual([]);
  });

  it.each([
    { serviceDeploymentMode: "services" },
    { composeDeployment: { totalServices: 1 } },
  ])("resolves a service release when its primary container record is stale: %j", async (meta) => {
    h.deploymentMeta = meta;
    h.containerId = "cid-retired";
    h.services = [{ id: "svc_app", name: "app", enabled: true, exposed: true }];
    h.serviceRows = [{ id: "row_app", serviceId: "svc_app", containerId: "cid-old" }];
    h.live = [container("app", "cid-new")];

    await getRuntimeLogs("proj_1", "org_1");

    expect(h.logTargets).toEqual(["cid-new"]);
    expect(h.healed).toEqual([{ rowId: "row_app", containerId: "cid-new" }]);
  });

  it.each([
    { projectId: "other-project", organizationId: "org_1" },
    { projectId: "proj_1", organizationId: "other-org" },
  ])("refuses a mismatched active deployment before reading logs: %j", async (owner) => {
    h.deploymentOwner = owner;
    h.live = [container("app", "cid-app")];
    await expect(getRuntimeLogs("proj_1", "org_1")).rejects.toThrow(/No running container/);
    await expect(streamRuntimeLogs("proj_1", "org_1", () => {})).rejects.toThrow(/No running container/);
    expect(h.logTargets).toEqual([]);
    expect(h.stream).not.toHaveBeenCalled();
    expect(h.listByDeploymentCalls).toBe(0);
  });

  it("disposes a runtime when establishing its log stream fails", async () => {
    h.stream.mockRejectedValueOnce(new Error("stream setup failed"));
    await expect(streamRuntimeLogs("proj_1", "org_1", () => {})).rejects.toThrow("stream setup failed");
    expect(h.dispose).toHaveBeenCalledOnce();
    expect(h.stop).not.toHaveBeenCalled();
  });
  it("keeps streaming resources alive until cleanup and disposes them once", async () => {
    const result = await streamRuntimeLogs("proj_1", "org_1", () => {}, { tail: 10 });
    expect(h.stream).toHaveBeenCalledWith("cid-db", expect.any(Function), { tail: 10 });
    expect(h.dispose).not.toHaveBeenCalled();
    result.cleanup();
    result.cleanup();
    expect(h.stop).toHaveBeenCalledOnce();
    expect(h.dispose).toHaveBeenCalledOnce();
  });
  it("streams the exposed app even though the deployment row records the db", async () => {
    h.services = [
      { id: "svc_db", name: "db", enabled: true, exposed: false },
      { id: "svc_app", name: "app", enabled: true, exposed: true },
    ];
    h.serviceRows = [
      { id: "row_db", serviceId: "svc_db", containerId: "cid-db" },
      { id: "row_app", serviceId: "svc_app", containerId: "cid-app" },
    ];
    h.live = [container("db", "cid-db"), container("app", "cid-app")];

    await getRuntimeLogs("proj_1", "org_1");

    expect(h.logTargets).toEqual(["cid-app"]);
  });

  it("heals a stale service row from the live host instead of handing docker a dead id", async () => {
    h.containerId = "cid-old";
    h.services = [{ id: "svc_app", name: "app", enabled: true, exposed: true }];
    h.serviceRows = [{ id: "row_app", serviceId: "svc_app", containerId: "cid-old" }];
    h.live = [container("app", "cid-new")];

    await getRuntimeLogs("proj_1", "org_1");

    expect(h.logTargets).toEqual(["cid-new"]);
    expect(h.healed).toEqual([{ rowId: "row_app", containerId: "cid-new" }]);
  });

  it("uses the recorded id for a single-app deployment and stops after one query", async () => {
    h.containerId = "cid-single";

    await getRuntimeLogs("proj_1", "org_1");

    expect(h.logTargets).toEqual(["cid-single"]);
    // The deployment's own rows answer "was this a service deploy", and there are
    // none — so nothing further is read. Opening logs must not fan out per call.
    expect(h.listByDeploymentCalls).toBe(1);
    expect(h.listByProjectCalls).toBe(0);
  });

  it("answers a HISTORICAL deployment from its own row and never rewrites it", async () => {
    // The live matcher keys on the project+service label, so it reports whatever
    // runs NOW. For an older release that is the wrong container, and healing from
    // it would rewrite history from a GET — these endpoints take any deployment id.
    h.activeDeploymentId = "dep_7";
    h.containerId = "cid-v3";
    h.services = [{ id: "svc_app", name: "app", enabled: true, exposed: true }];
    h.serviceRows = [{ id: "row_app", serviceId: "svc_app", containerId: "cid-v3" }];
    h.live = [container("app", "cid-v7")];

    await getDeploymentLogs("dep_1", "org_1", 2);

    expect(h.logTail).toBe(2);
    expect(h.logTargets).toEqual(["cid-v3"]);
    expect(h.healed).toEqual([]);
  });

  it("refuses the compose sentinel rather than dialling a container named 'compose'", async () => {
    h.containerId = "compose";

    await expect(getRuntimeLogs("proj_1", "org_1")).rejects.toThrow(
      /No running container for project/,
    );
    expect(h.logTargets).toEqual([]);
  });
});
