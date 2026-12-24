import { beforeEach, expect, it, vi } from "vitest";
import { reconcileDeployment } from "./reconcile.service";

const h = vi.hoisted(() => ({
  status: "reconciling",
  active: "previous",
  services: [] as string[],
  inspect: vi.fn(),
  updateService: vi.fn(),
  prune: vi.fn(),
}));

vi.mock("../../lib/server-reachability", () => ({ createReachabilityProbe: vi.fn() }));
vi.mock("@repo/db", () => ({
  repos: {
    deployment: {
      findById: async () => ({
        id: "candidate",
        projectId: "project",
        status: h.status,
        createdAt: new Date(2),
        containerId: "app",
      }),
      updateStatus: async (_id: string, status: string) => {
        h.status = status;
      },
    },
    serviceDeployment: {
      listByDeployment: async () =>
        h.services.map((id) => ({ id, containerId: id, status: "indeterminate" })),
      update: h.updateService,
    },
    project: {
      findById: async () => ({ id: "project", activeDeploymentId: h.active }),
      setActiveDeployment: async (_id: string, id: string) => {
        h.active = id;
      },
    },
  },
}));
vi.mock("../../lib/project-runtime-lock", () => ({
  withLiveProjectRuntimeMutation: (_id: string, work: () => Promise<unknown>) => work(),
}));
vi.mock("../../lib/active-deployment", () => ({
  findActiveDeployment: async () => ({ id: "previous", createdAt: new Date(1) }),
}));
vi.mock("../../lib/deployment-runtime", () => ({
  resolveDeploymentRuntime: async () => ({
    runtime: { supports: () => true, getContainerInfo: h.inspect },
  }),
  disposeRuntime: vi.fn(),
}));
vi.mock("./rollback/rollback-orchestrator", () => ({
  onDeploymentReady: vi.fn(),
  reconcileProjectRetentionSafe: h.prune,
}));

beforeEach(() => {
  vi.resetAllMocks();
  h.status = "reconciling";
  h.active = "previous";
  h.services = [];
  h.inspect.mockResolvedValue({ status: "running" });
  h.updateService.mockResolvedValue(undefined);
  h.prune.mockResolvedValue(undefined);
});

it.each([500, 503, 429, 408])(
  "retries a temporary inspection failure (%i) before settling the release",
  async (statusCode) => {
    h.inspect.mockRejectedValueOnce(Object.assign(new Error("inspect failed"), { statusCode }));
    expect(await reconcileDeployment("candidate")).toBe("unreachable");
    expect(h.status).toBe("reconciling");
    expect(h.active).toBe("previous");
    expect(h.prune).not.toHaveBeenCalled();

    expect(await reconcileDeployment("candidate")).toBe("finalized");
    expect(h.status).toBe("ready");
    expect(h.active).toBe("candidate");
  },
);

it("does not promote a partial release or publish sibling results during an incomplete inspection", async () => {
  h.services = ["web", "worker"];
  h.inspect
    .mockResolvedValueOnce({ status: "running" })
    .mockRejectedValueOnce(Object.assign(new Error("internal server error"), { statusCode: 500 }));
  expect(await reconcileDeployment("candidate")).toBe("unreachable");
  expect(h.active).toBe("previous");
  expect(h.updateService).not.toHaveBeenCalled();

  h.inspect
    .mockResolvedValueOnce({ status: "running" })
    .mockResolvedValueOnce({ status: "missing" });
  expect(await reconcileDeployment("candidate")).toBe("finalized");
  expect(h.status).toBe("partial_failure");
  expect(h.updateService).toHaveBeenCalledWith("worker", { status: "missing" });
});

it("still finalizes a confirmed stopped container", async () => {
  h.inspect.mockResolvedValueOnce({ status: "stopped" });
  expect(await reconcileDeployment("candidate")).toBe("finalized");
  expect(h.status).toBe("failed");
  expect(h.active).toBe("previous");
});
