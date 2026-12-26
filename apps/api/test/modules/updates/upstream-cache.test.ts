import "../mail/_setup-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The read path's freshness policy — i.e. "when is the cache allowed to answer?"
 *
 * The bug these exist for: the feed used to enumerate `update_status` ROWS. A
 * project the scanner had never reached had no row, so it was indistinguishable
 * from a project with nothing to report, and the issues page said "nothing needs
 * attention" while that same project's page showed a new commit sitting on main.
 * A six-hourly cron was the only thing that could ever create the row.
 *
 * So the invariants are:
 *
 *   1. Enumerate PROJECTS. A missing row is a question to answer, not a "no".
 *   2. A cached upstream answers only while it is still fresh AND still describes
 *      the project's current source. Otherwise re-poll — being silent until the
 *      next sweep is the failure, not the safe option.
 *   3. Every poll is written back, wherever it started. The project page and the
 *      tracker must not be able to know different things.
 *   4. A poll that came back empty-handed backs off for MINUTES, not the full TTL:
 *      one rate-limited request must not blind the tracker for six hours.
 *   5. Don't spend a round-trip on a project that cannot be behind (nothing
 *      deployed), and never spend two on one question at the same moment.
 */

const projectRepo = vi.hoisted(() => ({ listByOrganization: vi.fn(), findById: vi.fn() }));
const updateStatusRepo = vi.hoisted(() => ({
  listByOrg: vi.fn(),
  upsert: vi.fn(),
  deleteByProject: vi.fn(),
}));
const deploymentRepo = vi.hoisted(() => ({
  findById: vi.fn(),
  listInFlightByProject: vi.fn(),
}));
const serviceRepo = vi.hoisted(() => ({ listByProject: vi.fn(), listByDeployment: vi.fn() }));
const resolveUpstreamDrift = vi.hoisted(() => vi.fn());
const resolvePrivateGitHubImageRelease = vi.hoisted(() => vi.fn());
const redeployBuildSession = vi.hoisted(() => vi.fn());
const triggerDeployment = vi.hoisted(() => vi.fn());
const withRuntime = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/deployment-runtime", async original => ({
  ...await original<object>(), withDeploymentRuntime: withRuntime,
}));
vi.mock("@repo/platform/engine/lib/release-dist", async original => ({
  ...await original<object>(), resolvePrivateGitHubImageRelease,
}));

vi.mock("@repo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@repo/db")>();
  /** The feed reads in batches; answer those from the same single-row fakes. */
  const batch =
    <T>(read: (id: string) => Promise<T>) =>
    async (ids: string[]) =>
      new Map(await Promise.all(ids.map(async (id) => [id, await read(id)] as const)));
  return {
    ...actual,
    repos: {
      ...actual.repos,
      project: projectRepo,
      updateStatus: updateStatusRepo,
      deployment: {
        ...deploymentRepo,
        findManyById: batch(deploymentRepo.findById),
        listInFlightByProjects: batch(deploymentRepo.listInFlightByProject),
      },
      service: {
        ...serviceRepo,
        listByProjects: batch(serviceRepo.listByProject),
      },
      serviceDeployment: { listByDeployments: batch(serviceRepo.listByDeployment) },
    },
  };
});

// Only the network half is faked — evaluateDrift, hasDeployedSide and
// upstreamMatchesSource stay real, because they are what's under test with it.
vi.mock("@repo/platform/engine/modules/projects/project-crud.service", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@repo/platform/engine/modules/projects/project-crud.service")
    >();
  return { ...actual, resolveUpstreamDrift };
});

// Never reached here; stubbed so the module graph doesn't drag in the build pipeline.
vi.mock("@repo/platform/engine/modules/deployments/build.service", () => ({
  redeployBuildSession,
  triggerDeployment,
}));

import {
  applyProjectUpdate,
  getProjectDrift,
  listOrganizationUpdates,
  scanOrganizationUpdates,
} from "@repo/platform/engine/modules/updates/updates.service";
import {
  commitSourceKey,
  releaseSourceKey,
  type UpstreamDrift,
} from "@repo/platform/engine/modules/projects/project-crud.service";
import type { RequestContext } from "../../../src/lib/request-context";
import type { Project, UpdateStatus } from "@repo/db";

const SHIPPED = "13140747f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6";
const NEWER = "b80dd90aabbccddeeff00112233445566778899a";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const ctx = { organizationId: "org_1", userId: "user_1" } as RequestContext;

const project = (over: Partial<Project> = {}) =>
  ({
    id: "proj_1",
    organizationId: "org_1",
    name: "openship",
    slug: "openship",
    isApp: false,
    gitProvider: "github",
    gitOwner: "oblien",
    gitRepo: "openship",
    gitBranch: "main",
    appTemplateId: null,
    releaseSource: null,
    activeDeploymentId: over.id ? `dep_${over.id}` : "dep_live",
    ...over,
  }) as Project;

const upstream = (p: Project, latestSha: string | null): UpstreamDrift => ({
  supported: true,
  mode: "commit",
  key: commitSourceKey(p),
  latestSha,
  latestMessage: "Bump to v0.6.1 + announce",
});

/** A cache row as `updates:scan` would have written it. */
const cachedRow = (over: { key: string; latestSha: string | null; ageMs: number }): UpdateStatus =>
  ({
    id: "ups_1",
    organizationId: "org_1",
    projectId: "proj_1",
    kind: "commit",
    detail: { key: over.key, latestSha: over.latestSha, latestMessage: "cached message" },
    checkedAt: new Date(Date.now() - over.ageMs),
    createdAt: new Date(),
    updatedAt: new Date(),
  }) as UpdateStatus;

/** Let queued microtasks (and the bounded-concurrency workers) run. */
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(projects: Project[], rows: UpdateStatus[]) {
  projectRepo.listByOrganization.mockResolvedValue({ rows: projects });
  projectRepo.findById.mockImplementation(async (id: string) => projects.find((p) => p.id === id));
  updateStatusRepo.listByOrg.mockResolvedValue(rows);
  const deployments = new Map(projects.filter((p) => p.activeDeploymentId).map((p) => [
    p.activeDeploymentId,
    { id: p.activeDeploymentId, projectId: p.id, organizationId: p.organizationId, commitSha: SHIPPED },
  ]));
  deploymentRepo.findById.mockImplementation(async (id: string) => deployments.get(id));
}

beforeEach(() => {
  for (const fn of Object.values({
    ...projectRepo,
    ...updateStatusRepo,
    ...deploymentRepo,
    ...serviceRepo,
  })) {
    fn.mockReset();
  }
  resolveUpstreamDrift.mockReset();
  resolvePrivateGitHubImageRelease.mockReset();
  withRuntime.mockReset().mockRejectedValue(new Error("runtime unavailable"));
  redeployBuildSession.mockReset();
  triggerDeployment.mockReset().mockResolvedValue({ deployment: { id: "dep_updated" } });
  updateStatusRepo.upsert.mockResolvedValue(undefined);
  updateStatusRepo.deleteByProject.mockResolvedValue(undefined);
  deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
  deploymentRepo.listInFlightByProject.mockResolvedValue([]);
  serviceRepo.listByProject.mockResolvedValue([]);
  serviceRepo.listByDeployment.mockResolvedValue([]);
});

it.each(["project", "updates feed"] as const)("scopes private release discovery to the viewer of the %s", async (surface) => {
  const p = project({ gitProvider: "release", releaseSource: {
    mode: "github", artifactKind: "image", repo: "example/private-image", imageTemplate: "ghcr.io/example/private-image:{tag}",
  } });
  setup([p], []);
  deploymentRepo.findById.mockResolvedValue({ id: p.activeDeploymentId, projectId: p.id, organizationId: p.organizationId, releaseVersion: "1.0.0" });
  resolveUpstreamDrift.mockResolvedValue({ supported: true, mode: "release", key: releaseSourceKey(p), latestVersion: null, pinned: false });
  resolvePrivateGitHubImageRelease.mockResolvedValueOnce({ version: "1.1.0", tag: "v1.1.0" }).mockResolvedValueOnce(null);

  const other = { ...ctx, userId: "member-without-repo" };
  if (surface === "project") {
    expect(await getProjectDrift(ctx, p.id)).toMatchObject({ mode: "release", latestVersion: "1.1.0", behind: true });
    expect(await getProjectDrift(other, p.id)).toMatchObject({ mode: "release", latestVersion: null, behind: false });
  } else {
    expect(await listOrganizationUpdates(ctx, { behindOnly: true })).toEqual([
      expect.objectContaining({ projectId: p.id, kind: "release", latestLabel: expect.stringContaining("1.1.0"), behind: true }),
    ]);
    expect(await listOrganizationUpdates(other, { behindOnly: true })).toEqual([]);
  }
  expect(resolvePrivateGitHubImageRelease).toHaveBeenNthCalledWith(2, p.releaseSource, other);
  expect(updateStatusRepo.upsert.mock.calls.map(([row]) => row.detail.latestVersion)).toEqual([null, null]);
});

describe("a project with no cached row", () => {
  it("is polled and reported behind, not skipped as up to date", async () => {
    // The reported bug, at the read path: empty cache, real drift on the remote.
    const p = project();
    setup([p], []);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));

    const items = await listOrganizationUpdates(ctx, { behindOnly: true });

    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      projectId: "proj_1",
      kind: "commit",
      behind: true,
      currentLabel: SHIPPED.slice(0, 7),
      latestLabel: NEWER.slice(0, 7),
    });
  });

  it("compares with the new active release when a deployment finishes during a poll", async () => {
    const p = project();
    setup([p], []);
    const read = deploymentRepo.findById.getMockImplementation()!;
    resolveUpstreamDrift.mockImplementationOnce(async () => {
      projectRepo.findById.mockResolvedValue({ ...p, activeDeploymentId: "dep_new" });
      deploymentRepo.findById.mockImplementation(async (id: string) =>
        id === "dep_new"
          ? { id, projectId: p.id, organizationId: p.organizationId, commitSha: NEWER }
          : read(id),
      );
      return upstream(p, NEWER);
    });

    expect(await listOrganizationUpdates(ctx)).toMatchObject([
      { projectId: p.id, behind: false, currentLabel: NEWER.slice(0, 7) },
    ]);
  });

  it("writes what it polled back, so the next surface reads it for free", async () => {
    const p = project();
    setup([p], []);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));

    await listOrganizationUpdates(ctx);

    expect(updateStatusRepo.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_1",
        kind: "commit",
        // Full sha: the read path compares it, and a display prefix can't be.
        detail: expect.objectContaining({ latestSha: NEWER, key: "oblien/openship#main" }),
      }),
    );
  });

  it("keeps an update in the behind-only feed until its worker finishes, without re-polling upstream", async () => {
    const p = project();
    setup([p], [cachedRow({ key: commitSourceKey(p), latestSha: SHIPPED, ageMs: 1_000 })]);
    deploymentRepo.listInFlightByProject.mockResolvedValue([
      { id: "dep_update", commitSha: SHIPPED, trigger: "update", status: "ready" },
    ]);
    expect(await listOrganizationUpdates(ctx, { behindOnly: true })).toEqual([
      expect.objectContaining({ behind: false, latestInProgress: true, inProgressDeploymentId: "dep_update" }),
    ]);
    expect(resolveUpstreamDrift).not.toHaveBeenCalled();
    deploymentRepo.listInFlightByProject.mockResolvedValue([]);
    expect(await listOrganizationUpdates(ctx, { behindOnly: true })).toEqual([]);
  });

  it("does not poll a project with nothing deployed to be behind", async () => {
    setup([project({ activeDeploymentId: null })], []);

    const items = await listOrganizationUpdates(ctx);

    expect(resolveUpstreamDrift).not.toHaveBeenCalled();
    expect(items).toEqual([]);
  });
});

describe("mixed local and registry image cohorts", () => {
  const imageProject = project({
    id: "proj_images",
    name: "twenty-crm",
    gitProvider: null,
    gitOwner: null,
    gitRepo: null,
    gitBranch: null,
    activeDeploymentId: "dep_images",
  });
  const services = [
    {
      id: "svc_app",
      name: "app",
      image: "twenty-ven-production:local",
      build: null,
      enabled: true,
    },
    {
      id: "svc_db",
      name: "db",
      image: "postgres:16-alpine",
      build: null,
      enabled: true,
    },
  ];
  const imageUpstream: UpstreamDrift = {
    supported: true,
    mode: "image",
    digestByRef: {
      "twenty-ven-production:local": null,
      "postgres:16-alpine": "sha256:2222222222222222",
    },
  };

  function setupImageProject() {
    setup([imageProject], []);
    projectRepo.findById.mockResolvedValue(imageProject);
    deploymentRepo.findById.mockResolvedValue({
      id: "dep_images",
      projectId: imageProject.id,
      organizationId: imageProject.organizationId,
    });
    serviceRepo.listByProject.mockResolvedValue(services);
    serviceRepo.listByDeployment.mockResolvedValue([
      {
        serviceId: "svc_app",
        imageRef: "twenty-ven-production:local",
        imageDigest: null,
      },
      {
        serviceId: "svc_db",
        imageRef: "postgres:16-alpine",
        imageDigest: "sha256:1111111111111111",
      },
    ]);
    resolveUpstreamDrift.mockResolvedValue(imageUpstream);
  }

  it("reports the real moved digest without presenting identical version copy", async () => {
    setupImageProject();

    const [item] = await listOrganizationUpdates(ctx, { behindOnly: true });

    expect(item).toMatchObject({
      projectId: "proj_images",
      kind: "image",
      behind: true,
    });
    expect(item.currentLabel).toContain("16-alpine@111111111111");
    expect(item.latestLabel).toContain("16-alpine@222222222222");
    expect(item.currentLabel).not.toBe(item.latestLabel);
  });

  it("applies only the moved sidecar and excludes the local image from the deployment", async () => {
    setupImageProject();

    await expect(applyProjectUpdate(ctx, imageProject.id)).resolves.toMatchObject({
      deployment_id: "dep_updated", project_id: imageProject.id,
    });
    expect(triggerDeployment).toHaveBeenCalledWith(ctx, {
      projectId: imageProject.id,
      environment: undefined,
      trigger: "update",
      serviceIds: ["svc_db"],
      strictServiceScope: true,
    });
    expect(redeployBuildSession).not.toHaveBeenCalled();
  });

  it("formats real RepoDigests correctly when the registry has a port", async () => {
    setupImageProject();
    const ref = "registry.example.com:5000/team/db:16-alpine";
    serviceRepo.listByProject.mockResolvedValue([{ ...services[1], image: ref }]);
    serviceRepo.listByDeployment.mockResolvedValue([{
      serviceId: "svc_db", imageRef: ref,
      imageDigest: "registry.example.com:5000/team/db@sha256:1111111111111111",
    }]);
    resolveUpstreamDrift.mockResolvedValue({
      ...imageUpstream, digestByRef: { [ref]: "sha256:2222222222222222" },
    });
    const [item] = await listOrganizationUpdates(ctx, { behindOnly: true });
    expect(item.currentLabel).toBe("16-alpine@111111111111");
    expect(item.latestLabel).toBe("16-alpine@222222222222");
  });

  it("keeps unknown images visible in the filtered feed without claiming an update", async () => {
    setupImageProject();
    serviceRepo.listByProject.mockResolvedValue([services[0]]);
    const items = await listOrganizationUpdates(ctx, { behindOnly: true });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ behind: false, unverified: true,
      detail: { services: [expect.objectContaining({ unknown: true })] },
    });
    expect(withRuntime).not.toHaveBeenCalled();
  });

  it("returns the unknown row when runtime resolution stalls instead of dropping it", async () => {
    vi.useFakeTimers();
    try {
    setupImageProject();
    serviceRepo.listByProject.mockResolvedValue([services[0]]);
    serviceRepo.listByDeployment.mockResolvedValue([{
      serviceId: "svc_app", imageRef: services[0].image, imageDigest: null, containerId: "container-app",
    }]);
    withRuntime.mockReturnValue(new Promise(() => {}));
    const pending = listOrganizationUpdates(ctx, { behindOnly: true });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(await pending).toEqual([expect.objectContaining({ behind: false, unverified: true })]);
    expect(withRuntime).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("does not start a deployment when no newer image can be confirmed", async () => {
    setupImageProject();
    resolveUpstreamDrift.mockResolvedValue({
      ...imageUpstream,
      digestByRef: { "twenty-ven-production:local": null, "postgres:16-alpine": null },
    });
    await expect(applyProjectUpdate(ctx, imageProject.id)).rejects.toThrow("No newer service images");
    expect(triggerDeployment).not.toHaveBeenCalled();
    expect(redeployBuildSession).not.toHaveBeenCalled();
  });
});

describe("when the cached row is allowed to answer", () => {
  it("reuses a fresh row without touching the network", async () => {
    const p = project();
    setup([p], [cachedRow({ key: commitSourceKey(p), latestSha: NEWER, ageMs: 30 * MINUTE })]);

    const items = await listOrganizationUpdates(ctx);

    expect(resolveUpstreamDrift).not.toHaveBeenCalled();
    expect(items[0]).toMatchObject({ behind: true, latestLabel: NEWER.slice(0, 7) });
  });

  it("still compares it against the CURRENT deployment", async () => {
    // Same row, but the operator has since shipped that commit. No invalidation
    // ran, and none is needed — the deployed side was never in the cache.
    const p = project();
    setup([p], [cachedRow({ key: commitSourceKey(p), latestSha: NEWER, ageMs: 30 * MINUTE })]);
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: NEWER });

    const items = await listOrganizationUpdates(ctx, { behindOnly: true });

    expect(items).toEqual([]);
  });

  it("polls fresh upstream when cache row was cleared by deployment success", async () => {
    const p = project();
    // Cache was invalidated on deploy, so no cached row exists for this project:
    setup([p], []);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: NEWER });

    const items = await listOrganizationUpdates(ctx, { behindOnly: true });

    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(items).toEqual([]);
  });

  it("re-polls once the row has outlived the scan interval", async () => {
    const p = project();
    setup([p], [cachedRow({ key: commitSourceKey(p), latestSha: SHIPPED, ageMs: 7 * HOUR })]);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));

    const items = await listOrganizationUpdates(ctx);

    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(items[0]).toMatchObject({ behind: true, latestLabel: NEWER.slice(0, 7) });
  });

  it("re-polls a repointed branch instead of going quiet until the next sweep", async () => {
    // Row was polled for main; the project now tracks a release branch. Nothing
    // told the cache — it just stops matching the question.
    const p = project({ gitBranch: "release/0.6" });
    setup([p], [cachedRow({ key: "oblien/openship#main", latestSha: NEWER, ageMs: MINUTE })]);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));

    const items = await listOrganizationUpdates(ctx);

    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(items[0]).toMatchObject({ behind: true });
  });
});

describe("a poll that resolved nothing", () => {
  it("is retried after minutes, not after the full TTL", async () => {
    const p = project();
    setup([p], [cachedRow({ key: commitSourceKey(p), latestSha: null, ageMs: 20 * MINUTE })]);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));

    const items = await listOrganizationUpdates(ctx);

    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(items[0]).toMatchObject({ behind: true });
  });

  it("is not retried on every single request in the meantime", async () => {
    const p = project();
    setup([p], [cachedRow({ key: commitSourceKey(p), latestSha: null, ageMs: 2 * MINUTE })]);

    const items = await listOrganizationUpdates(ctx);

    expect(resolveUpstreamDrift).not.toHaveBeenCalled();
    // Unknown upstream is never evidence of drift.
    expect(items[0]).toMatchObject({ behind: false, latestLabel: null });
  });
});

describe("concurrent askers", () => {
  it("share one poll per project", async () => {
    // The home card, the issues page and a project page can all land in the same
    // second. On a cold cache that used to be three identical GitHub calls.
    const p = project();
    setup([p], []);
    let release: (u: UpstreamDrift) => void = () => {};
    resolveUpstreamDrift.mockReturnValue(
      new Promise<UpstreamDrift>((r) => {
        release = r;
      }),
    );

    const first = listOrganizationUpdates(ctx);
    const second = listOrganizationUpdates(ctx);
    await flush();
    release(upstream(p, NEWER));
    const [a, b] = await Promise.all([first, second]);

    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(a[0]).toMatchObject({ behind: true });
    expect(b[0]).toMatchObject({ behind: true });
  });
});

describe("getProjectDrift (the project page banner)", () => {
  it("always polls, and caches what it learned for the other surfaces", async () => {
    const p = project();
    setup([p], []);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));

    const status = await getProjectDrift(ctx, "proj_1");

    expect(status).toMatchObject({ supported: true, behind: true, latestSha: NEWER });
    expect(updateStatusRepo.upsert).toHaveBeenCalledTimes(1);
  });

  it("reports nothing for a project that has never deployed", async () => {
    const p = project({ activeDeploymentId: null });
    setup([p], []);

    expect(await getProjectDrift(ctx, "proj_1")).toEqual({ supported: false });
    expect(resolveUpstreamDrift).not.toHaveBeenCalled();
  });
});

describe("stalled upstream polls (GH-880)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    vi.useRealTimers();
  });

  it("bounds a shared poll, records unknown state, backs off, and recovers without a restart", async () => {
    const p = project({ id: "deadline-resolver" });
    setup([p], []);
    let release!: (value: UpstreamDrift) => void;
    resolveUpstreamDrift.mockReturnValueOnce(
      new Promise<UpstreamDrift>((r) => {
        release = r;
      }),
    );
    const first = listOrganizationUpdates(ctx);
    const second = getProjectDrift(ctx, p.id);
    const scan = scanOrganizationUpdates(ctx, ctx.organizationId);
    await vi.advanceTimersByTimeAsync(8_001);
    expect((await first)[0]).toMatchObject({ behind: false, latestLabel: null });
    expect(await second).toMatchObject({ supported: true, latestSha: null, behind: false });
    expect(await scan).toEqual({ scanned: 1, supported: 1 });
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(updateStatusRepo.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: p.id,
        kind: "commit",
        detail: expect.objectContaining({ latestSha: null }),
      }),
    );
    await listOrganizationUpdates(ctx);
    await getProjectDrift(ctx, p.id);
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    let next!: (value: UpstreamDrift) => void;
    resolveUpstreamDrift.mockReturnValueOnce(
      new Promise<UpstreamDrift>((r) => {
        next = r;
      }),
    );
    const recovered = getProjectDrift(ctx, p.id);
    await vi.advanceTimersByTimeAsync(0);
    // The original promise wakes during a NEW poll: it must neither write old
    // data nor remove the new poll's deduplication entry.
    release(upstream(p, SHIPPED));
    await vi.advanceTimersByTimeAsync(0);
    const shared = listOrganizationUpdates(ctx);
    await vi.advanceTimersByTimeAsync(0);
    next(upstream(p, NEWER));
    expect(await recovered).toMatchObject({ behind: true, latestSha: NEWER });
    expect((await shared)[0]).toMatchObject({ behind: true });
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(2);
    expect(updateStatusRepo.upsert).toHaveBeenCalledTimes(2);
    expect(updateStatusRepo.upsert.mock.calls[1][0].detail.latestSha).toBe(NEWER);
  });

  it("returns the known version when persistence hangs and retains backoff without the database", async () => {
    const p = project({ id: "deadline-write" });
    setup([p], []);
    resolveUpstreamDrift.mockResolvedValue(upstream(p, NEWER));
    updateStatusRepo.upsert.mockReturnValueOnce(new Promise(() => {}));
    const pending = listOrganizationUpdates(ctx);
    await vi.advanceTimersByTimeAsync(2_501);
    expect((await pending)[0]).toMatchObject({ behind: true });
    expect(await getProjectDrift(ctx, p.id)).toMatchObject({ latestSha: NEWER });
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
    expect(updateStatusRepo.upsert).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await getProjectDrift(ctx, p.id);
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(2);
    expect(updateStatusRepo.upsert).toHaveBeenCalledTimes(2);
  });

  it("bounds a failed poll AND failed write and keeps healthy project updates", async () => {
    const bad = project({ id: "deadline-both" }),
      good = project({ id: "deadline-healthy" });
    setup([bad, good], []);
    resolveUpstreamDrift.mockImplementation((_actor, p) =>
      p.id === bad.id ? new Promise(() => {}) : Promise.resolve(upstream(good, NEWER)),
    );
    updateStatusRepo.upsert.mockImplementation((row) =>
      row.projectId === bad.id ? new Promise(() => {}) : Promise.resolve(),
    );
    const pending = listOrganizationUpdates(ctx);
    await vi.advanceTimersByTimeAsync(10_501);
    expect(await pending).toMatchObject([
      { projectId: good.id, behind: true },
      { projectId: bad.id, behind: false },
    ]);
    await listOrganizationUpdates(ctx);
    expect(resolveUpstreamDrift.mock.calls.filter(([, p]) => p.id === bad.id)).toHaveLength(1);
  });

  it("uses one feed deadline across concurrency waves instead of multiplying the timeout", async () => {
    setup(
      Array.from({ length: 30 }, (_, n) => project({ id: `deadline-wave-${n}` })),
      [],
    );
    resolveUpstreamDrift.mockReturnValue(new Promise(() => {}));
    const pending = listOrganizationUpdates(ctx);
    await vi.advanceTimersByTimeAsync(12_001);
    expect(await pending).toHaveLength(6);
    expect(resolveUpstreamDrift.mock.calls.length).toBeLessThan(30);
  });

  it("persists an unanswered image poll as short-lived unknown state", async () => {
    const p = project({ id: "deadline-images", gitOwner: null, gitRepo: null });
    setup([p], []);
    serviceRepo.listByProject.mockResolvedValue([
      { id: "svc", image: "example/app:latest", enabled: true },
    ]);
    resolveUpstreamDrift.mockReturnValue(new Promise(() => {}));
    const pending = listOrganizationUpdates(ctx);
    await vi.advanceTimersByTimeAsync(8_001);
    expect((await pending)[0]).toMatchObject({ kind: "image", behind: false, latestLabel: null });
    const row = updateStatusRepo.upsert.mock.calls[0][0];
    expect(row).toMatchObject({ kind: "image", detail: { digestByRef: {} } });
    updateStatusRepo.listByOrg.mockResolvedValue([row]);
    await listOrganizationUpdates(ctx);
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(1);
  });

  it("does not apply a failed branch's backoff to a newly selected branch", async () => {
    const p = project({ id: "deadline-repointed" });
    setup([p], []);
    resolveUpstreamDrift.mockRejectedValueOnce(new Error("provider offline"));
    await getProjectDrift(ctx, p.id);
    const changed = { ...p, gitBranch: "release" };
    setup([changed], []);
    resolveUpstreamDrift.mockResolvedValue(upstream(changed, NEWER));
    expect(await getProjectDrift(ctx, p.id)).toMatchObject({ behind: true, branch: "release" });
    expect(resolveUpstreamDrift).toHaveBeenCalledTimes(2);
  });
});
