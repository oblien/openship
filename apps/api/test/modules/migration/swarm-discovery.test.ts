import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  runtime: vi.fn(),
  prune: vi.fn(),
  instance: vi.fn(),
  source: {
    purpose: "deployment",
    isLocal: false,
    sshHost: "remote.example",
    organizationId: "org-a",
  },
}));
vi.mock("@repo/platform/engine/modules/migration/migration-access", () => ({
  requireMigrationServer: async () => h.source,
}));
vi.mock("@repo/platform/engine/modules/migration/migration-runtime", () => ({
  createMigrationDockerRuntime: h.runtime,
  withMigrationExecution: async (_id: string, _org: string, run: (exec: unknown) => unknown) =>
    run({}),
}));
vi.mock("@repo/platform/engine/lib/openship-manifest-sync", () => ({
  pruneOrphanManifestArtifacts: h.prune,
}));
vi.mock("@repo/platform/engine/lib/openship-manifest", () => ({
  readManifest: vi.fn(),
  projectSnapshotExists: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/migration/proxy-route-scan", () => ({
  scanProxyRoutes: async () => ({ routesByPort: new Map(), warnings: [] }),
}));
vi.mock("@repo/db", () => ({
  repos: {
    user: { findFoundingAdmin: async () => ({ id: "owner" }) },
    project: { listByOrganization: async () => ({ rows: [] }) },
  },
}));
vi.mock("@repo/platform/engine/lib/instance-authorization", () => ({
  instanceAuthorization: { assert: h.instance },
}));
import type { ExecutionContext } from "@repo/platform";
import {
  discoverServerStack,
  revealContainerEnv,
} from "@repo/platform/engine/modules/migration/docker-inspect.service";

beforeEach(() => {
  vi.clearAllMocks();
  h.prune.mockResolvedValue(undefined);
  h.source.isLocal = false;
  h.source.sshHost = "remote.example";
  h.source.organizationId = "org-a";
  h.source.purpose = "deployment";
});
it.each([
  { onlyContainerIds: ["selected"] },
  { onlyContainerIds: ["managed"] },
  { onlyContainerIds: [] },
])(
  "limits Docker inspection to the project selection $onlyContainerIds across ownership groups",
  async ({ onlyContainerIds }) => {
    const inspectContainer = vi.fn(async () => null);
    h.runtime.mockResolvedValue({
      assertReachable: async () => {},
      dispose: vi.fn(),
      listAllContainers: async () => [
        { id: "selected", labels: {} },
        { id: "unrelated", labels: {} },
        { id: "managed", labels: { "openship.project": "another-project" } },
      ],
      inspectContainer,
      listAllVolumes: async () => [],
      listAllNetworks: async () => [],
    });
    await discoverServerStack("server-a", "org-a", undefined, { onlyContainerIds });
    expect(inspectContainer.mock.calls).toEqual(onlyContainerIds.map((id) => [id]));
    expect(h.prune).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "excludes scheduler tasks before inspecting secrets, including flat import=%s, while retaining recovery artifacts",
  async (flatDocker) => {
    const detail = {
      id: "standalone",
      name: "cache",
      image: "redis:7",
      imageId: "sha256:a",
      state: "running",
      env: [],
      labels: {},
      ports: [],
      mounts: [],
      networks: [],
    };
    const inspectContainer = vi.fn(async () => detail),
      dispose = vi.fn();
    h.runtime.mockResolvedValue({
      assertReachable: async () => {},
      dispose,
      inspectContainer,
      listAllContainers: async () => [
        detail,
        { id: "swarm-a", labels: { "com.docker.swarm.service.name": "shop_web" } },
        {
          id: "swarm-b",
          labels: { "com.docker.swarm.task.id": "task", "openship.project": "proj_swarm" },
        },
      ],
      listAllVolumes: async () => [],
      listAllNetworks: async () => [],
      inspectImageEnv: async () => [],
      inspectImageCmd: async () => [],
    });
    const progress = vi.fn();
    const result = await discoverServerStack("server-a", "org-a", progress, { flatDocker });
    expect(result.services.map((service) => service.containerId)).toEqual(["standalone"]);
    expect(result.openshipProjects).toEqual([]);
    expect(inspectContainer.mock.calls).toEqual([["standalone"]]);
    expect(h.prune).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ liveProjectIds: new Set(["proj_swarm"]) }),
    );
    expect(progress.mock.calls.some(([message]) => message.includes("Excluding 2 Swarm"))).toBe(
      true,
    );
    expect(dispose).toHaveBeenCalledOnce();
  },
);

const actor = { organizationId: "org-a" } as ExecutionContext;

function inventory() {
  const row = (id: string, project: string, service: string) => ({
    id,
    name: id,
    image: "app:1",
    imageId: "sha256:a",
    state: "running",
    composeProject: project,
    composeService: service,
    env: ["COLOR=green"],
    labels: {},
    ports: [],
    mounts: [],
    networks: [],
  });
  const containers = [
    row("first", "one", "api"),
    row("second", "one", "dashboard"),
    row("third", "two", "api"),
    row("fourth", "two", "dashboard"),
    row("db", "two", "postgres"),
    { ...row("partial", "three", "api"), image: "example.test/openship-api:latest" },
    row("other", "four", "worker"),
    { ...row("owned", "four", "managed"), labels: { "openship.project": "proj_other" } },
    { ...row("task", "four", "task"), labels: { "com.docker.swarm.task.id": "abc" } },
  ];
  const inspectContainer = vi.fn(async (id: string) => containers.find((c) => c.id === id));
  const dispose = vi.fn();
  h.runtime.mockResolvedValue({
    assertReachable: async () => {},
    dispose,
    inspectContainer,
    listAllContainers: async () => containers,
    listAllVolumes: async () => [],
    listAllNetworks: async () => [],
    inspectImageEnv: async () => [],
    inspectImageCmd: async () => [],
  });
  return { inspectContainer, dispose };
}

it("uses the execution layer's local classification for a host alias", async () => {
  h.source.sshHost = "localhost";
  h.source.organizationId = "org_owner";
  h.instance.mockRejectedValueOnce(new Error("requires instance access"));
  await expect(
    revealContainerEnv({ ...actor, organizationId: "org_owner" }, "server-a", "other"),
  ).rejects.toThrow("requires instance access");
  expect(h.runtime).not.toHaveBeenCalled();
});

it("requires instance authority on the local server before connecting", async () => {
  h.source.isLocal = true;
  h.instance.mockRejectedValueOnce(new Error("requires instance access"));
  await expect(revealContainerEnv(actor, "server-a", "other")).rejects.toThrow(
    "requires instance access",
  );
  expect(h.runtime).not.toHaveBeenCalled();
});

it("identifies protected stacks before narrowing a scan or revealing one container", async () => {
  h.source.isLocal = true;
  const { inspectContainer, dispose } = inventory();
  const result = await discoverServerStack("server-a", "org-a", undefined, {
    flatDocker: true,
    onlyContainerIds: ["third"],
  });
  expect(result.services).toEqual([]);
  for (const id of ["first", "third", "db", "partial", "task", "unknown", "worker"]) {
    await expect(revealContainerEnv(actor, "server-a", id, true)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
  await expect(revealContainerEnv(actor, "server-a", "owned")).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(inspectContainer).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(9);
  await expect(revealContainerEnv(actor, "server-a", "other")).resolves.toEqual({ COLOR: "green" });
  expect(inspectContainer.mock.calls).toEqual([["other"]]);
});

it("allows eligible remote services and refuses an identity change after listing", async () => {
  const { inspectContainer } = inventory();
  await expect(revealContainerEnv(actor, "server-a", "first")).resolves.toEqual({ COLOR: "green" });
  await expect(revealContainerEnv(actor, "server-a", "owned", true)).resolves.toEqual({
    COLOR: "green",
  });
  expect(h.instance).not.toHaveBeenCalled();
  inspectContainer.mockResolvedValueOnce({ id: "changed" } as never);
  await expect(revealContainerEnv(actor, "server-a", "first")).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});
