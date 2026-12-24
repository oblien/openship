import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";

const h = vi.hoisted(() => ({
  find: vi.fn(),
  services: vi.fn(),
  rows: vi.fn(),
  active: vi.fn(),
  runtime: vi.fn(),
  builds: vi.fn(),
  trigger: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: {
    project: { findById: h.find },
    service: { listByProject: h.services, listByDeployment: h.rows },
  },
}));
vi.mock("@repo/platform/engine/lib/active-deployment", () => ({ findActiveDeployment: h.active }));
vi.mock("@repo/platform/engine/lib/project-runtime-lock", () => ({
  withLiveProjectRuntimeMutation: async (_id: string, work: (project: unknown) => unknown) =>
    work(await h.find()),
}));
vi.mock("@repo/platform/engine/lib/platform-config", () => ({
  platform: () => ({ target: "selfhosted", runtime: { name: "docker" } }),
}));
vi.mock("@repo/platform/engine/lib/deployment-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/platform/engine/lib/deployment-runtime")>()),
  withDeploymentRuntime: h.runtime,
}));
vi.mock("@repo/platform/engine/modules/deployments/build.service", () => ({
  checkNoActiveBuild: h.builds,
  triggerDeployment: h.trigger,
}));

import { createWorkloadScalingOperations } from "@repo/platform/engine/modules/projects/workload-scaling.operations";
const ctx = { organizationId: "org", userId: "user" } as ExecutionContext;
const updatedAt = new Date("2026-11-17T00:00:00.000Z");
const project = () => ({
  id: "project",
  slug: "app",
  organizationId: "org",
  activeDeploymentId: "active",
  serverId: "server",
  clusterId: null,
  deployTarget: "server",
  runtimeMode: "docker",
  framework: "express",
  hasServer: true,
  updatedAt,
  replicas: 2,
});
const service = () => ({
  id: "api",
  projectId: "project",
  name: "api",
  kind: "compose",
  enabled: true,
  image: "team/api:stable",
  replicas: 3,
  updatedAt,
});
const status = { desired: 2, ready: 2, pods: [] };
const runtime = { supports: () => true, status: vi.fn(async () => status) };
const operations = createWorkloadScalingOperations(h.audit);
const input = () => ({
  replicas: 3,
  expectedDeploymentId: "active",
  expectedUpdatedAt: updatedAt.toISOString(),
});
beforeEach(() => {
  vi.resetAllMocks();
  h.find.mockResolvedValue(project());
  h.services.mockResolvedValue([]);
  h.rows.mockResolvedValue([{ serviceId: "api", containerId: "api-container" }]);
  h.active.mockResolvedValue({
    id: "active",
    containerId: "app-container",
    meta: { serverId: "server", replicas: 2, composeServices: [{ name: "api", replicas: 3 }] },
  });
  runtime.status.mockResolvedValue(status);
  h.runtime.mockImplementation(async (_dep, work) => work(runtime));
  h.trigger.mockResolvedValue({ deployment: { id: "configuration-release" } });
});
describe("single-server replica operations", () => {
  it("reports observed and frozen counts without treating the saved count as readiness", async () => {
    h.find.mockResolvedValue({ ...project(), replicas: 4 });
    expect(await operations.getWorkloadScaling(ctx, "project", {})).toMatchObject({
      replicas: 4,
      activeReplicas: 2,
      status,
      unavailableReason: null,
    });
  });
  it("passes the reviewed version to the configuration release transaction", async () => {
    expect(await operations.scaleWorkload(ctx, "project", input())).toEqual({
      deploymentId: "configuration-release",
    });
    expect(h.find).toHaveBeenCalledOnce(); // Reuse the project loaded under the mutation lock.
    expect(h.trigger).toHaveBeenCalledWith(ctx, {
      projectId: "project",
      refresh: true,
      trigger: "configuration",
      replicaChanges: {
        replicas: 3,
        expectedActiveDeploymentId: "active",
        expectedProjectUpdatedAt: updatedAt,
      },
    });
  });
  it("changes only the selected service, while omitted service counts remain one", async () => {
    h.services.mockResolvedValue([service()]);
    await operations.scaleWorkload(ctx, "project", {
      ...input(),
      serviceId: "api",
      replicas: 4,
      expectedUpdatedAt: `${updatedAt.toISOString()}/${updatedAt.toISOString()}`,
    });
    expect(h.trigger).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        strictServiceScope: true,
        serviceIds: ["api"],
        replicaChanges: expect.objectContaining({
          replicas: 4,
          service: { id: "api", name: "api", expectedUpdatedAt: updatedAt },
        }),
      }),
    );
    h.services.mockResolvedValue([{ ...service(), replicas: null }]);
    expect(await operations.getWorkloadScaling(ctx, "project", { serviceId: "api" })).toMatchObject(
      { replicas: 1 },
    );
  });
  it("maps the materialized application row back to the same project count", async () => {
    h.services.mockResolvedValue([
      {
        ...service(),
        id: "app",
        name: "app",
        kind: "monorepo",
        image: null,
        sortOrder: -1,
        replicas: null,
      },
    ]);
    expect(await operations.getWorkloadScaling(ctx, "project", { serviceId: "app" })).toMatchObject(
      { replicas: 2, serviceId: null },
    );
    await operations.scaleWorkload(ctx, "project", { ...input(), serviceId: "app" });
    expect(h.trigger.mock.calls[0]![1].replicaChanges.service).toBeUndefined();
  });
  it("requires a real service target and checks its runtime before changing a Compose release", async () => {
    h.active.mockResolvedValue({
      id: "active",
      containerId: "compose",
      meta: { serverId: "server" },
    });
    await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toMatchObject({
      code: "WORKLOAD_REPLICAS_UNAVAILABLE",
    });
    expect(h.trigger).not.toHaveBeenCalled();
    h.services.mockResolvedValue([
      {
        ...service(),
        id: "app",
        name: "app",
        image: null,
        kind: "monorepo",
        sortOrder: -1,
        replicas: null,
      },
    ]);
    h.rows.mockResolvedValue([{ serviceId: "app", containerId: "app-member" }]);
    await operations.scaleWorkload(ctx, "project", input());
    expect(runtime.status).toHaveBeenCalledWith("app-member");
    expect(h.trigger).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ serviceIds: ["app"], strictServiceScope: true }),
    );
  });

  it("leaves the audit untouched when deployment admission refuses the change", async () => {
    h.trigger.mockRejectedValue(new Error("Admission denied"));
    await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toThrow(
      "Admission denied",
    );
    expect(h.audit).not.toHaveBeenCalled();
  });
  it.each([
    ["managed Cloud with an old server release", { workspaceId: "workspace" }],
    ["hosted provider", { providerImport: { provider: "aws" } }],
    ["different server", { serverId: "other" }],
    ["bare server", { runtimeMode: "bare" }],
  ] as const)("blocks %s before inspecting containers or queuing a release", async (_, binding) => {
    h.find.mockResolvedValue({ ...project(), ...binding });
    h.services.mockResolvedValue([service()]);
    const view = await operations.getWorkloadScaling(ctx, "project", { serviceId: "api" });
    expect(view.unavailableReason).toBeTruthy();
    await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toMatchObject({
      code: "WORKLOAD_REPLICAS_UNAVAILABLE",
    });
    expect(h.rows).not.toHaveBeenCalled();
    expect(h.runtime).not.toHaveBeenCalled();
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it("does not inspect a legacy Cloud release after switching the project to a server", async () => {
    h.active.mockResolvedValue({
      id: "active",
      containerId: "old",
      meta: { managedWorkspaceId: "old-space", serverId: "server" },
    });
    await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toMatchObject({
      code: "WORKLOAD_REPLICAS_UNAVAILABLE",
    });
    expect(h.runtime).not.toHaveBeenCalled();
    expect(h.trigger).not.toHaveBeenCalled();
  });

  it("refuses foreign projects and services before resolving any runtime", async () => {
    await expect(
      operations.getWorkloadScaling(ctx, "project", { serviceId: "foreign" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    h.find.mockResolvedValue({ ...project(), organizationId: "other" });
    await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(h.runtime).not.toHaveBeenCalled();
  });
  it.each(["version", "deployment"])("refuses stale %s without queuing work", async (reason) => {
    const request = input();
    if (reason === "version") request.expectedUpdatedAt = "old";
    if (reason === "deployment") request.expectedDeploymentId = "old";
    await expect(operations.scaleWorkload(ctx, "project", request)).rejects.toMatchObject({
      code: "WORKLOAD_SCALING_CONFLICT",
    });
    expect(h.trigger).not.toHaveBeenCalled();
  });
  it.each(["unsupported", "unreachable", "destination changed", "writable storage", "database"])(
    "refuses %s before changing intent",
    async (reason) => {
      if (reason === "unsupported")
        h.runtime.mockImplementation(async (_dep, work) => work({ supports: () => false }));
      if (reason === "unreachable") h.runtime.mockRejectedValue(new Error("Target unavailable"));
      if (reason === "destination changed")
        h.find.mockResolvedValue({ ...project(), serverId: "other" });
      if (reason === "writable storage")
        h.find.mockResolvedValue({ ...project(), volumes: ["data:/data"] });
      if (reason === "database") h.find.mockResolvedValue({ ...project(), framework: "postgres" });
      await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toMatchObject({
        code: "WORKLOAD_REPLICAS_UNAVAILABLE",
      });
      expect(h.trigger).not.toHaveBeenCalled();
    },
  );
  it("does not change the configuration while another deployment is active", async () => {
    h.builds.mockRejectedValue(new Error("Deployment already running"));
    await expect(operations.scaleWorkload(ctx, "project", input())).rejects.toThrow(
      /already running/,
    );
  });
  it("uses the shared static-service classification, including inherited commands", async () => {
    h.services.mockResolvedValue([{ ...service(), kind: "monorepo", framework: "vite" }]);
    expect(await operations.getWorkloadScaling(ctx, "project", { serviceId: "api" })).toMatchObject(
      {
        unavailableReason: "Static files have no application process to replicate.",
      },
    );
    expect(h.runtime).not.toHaveBeenCalled();
    h.find.mockResolvedValue({ ...project(), startCommand: "node server.js" });
    expect(await operations.getWorkloadScaling(ctx, "project", { serviceId: "api" })).toMatchObject(
      {
        unavailableReason: null,
      },
    );
  });
  it("rejects scaling a provider with a shared namespace dependent", async () => {
    h.services.mockResolvedValue([
      service(),
      { ...service(), id: "sidecar", name: "sidecar", advanced: { networkMode: "service:api" } },
    ]);
    const view = await operations.getWorkloadScaling(ctx, "project", { serviceId: "api" });
    expect(view.unavailableReason).toContain('Service "sidecar" shares');
    expect(h.runtime).not.toHaveBeenCalled();
  });
});
