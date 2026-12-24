import "../mail/_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `evaluateDrift` decides "is an update available?" from a POSSIBLY CACHED upstream
 * state and the project's LIVE deployed state. The split exists because of a real
 * bug: the cache used to store both halves, so a row polled mid-window kept
 * advertising "update available 1f73d58 → 282619c" for a project whose own
 * deployment list showed 282619c shipped days earlier. Seven code paths move
 * `activeDeploymentId`; only one ever refreshed the cache.
 *
 * So what these pin is the invariant that replaced those seven hooks:
 *
 *   1. The deployed side is READ, never remembered. The same cached upstream must
 *      produce different verdicts as the active deployment moves — that's what
 *      makes the Issues feed agree with the project page by construction.
 *   2. A cached upstream is only answerable for the SOURCE it was polled from.
 *      Repoint the branch, the release source, or a service's tag and the row
 *      becomes a miss (reported as "no update"), not a comparison against the
 *      wrong question's answer. This is why no code path needs to invalidate.
 *   3. Fail-soft everywhere. An unresolvable HEAD/digest is never evidence of
 *      drift — we don't show a nudge the operator can disprove.
 *   4. In-flight suppression is live, so pressing Update quiets the nudge at once
 *      instead of waiting for the next scan.
 */

const deploymentRepo = vi.hoisted(() => ({
  findById: vi.fn(),
  listInFlightByProject: vi.fn(),
}));
const serviceRepo = vi.hoisted(() => ({ listByProject: vi.fn(), listByDeployment: vi.fn() }));
const compareCommits = vi.hoisted(() => vi.fn());
const impactIO = vi.hoisted(() => ({ read: vi.fn(), tree: vi.fn() }));

vi.mock("@repo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@repo/db")>();
  return {
    ...actual,
    repos: { ...actual.repos, deployment: deploymentRepo, service: serviceRepo },
  };
});

vi.mock("@repo/platform/engine/modules/github/github.service", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  compareCommits, getFileContent: impactIO.read, listRepositoryTree: impactIO.tree,
}));

import {
  commitSourceKey,
  evaluateDrift,
  releaseSourceKey,
  type UpstreamDrift,
} from "@repo/platform/engine/modules/projects/project-crud.service";
import type { Project } from "@repo/db";
import { resolveSmartRoute } from "@repo/platform/engine/modules/deployments/smart-route";

const SHIPPED = "13140747f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6";
const NEWER = "282619c7aabbccddeeff00112233445566778899".padEnd(40, "0");

const gitProject = (over: Partial<Project> = {}) =>
  ({
    id: "proj_1",
    organizationId: "org_1",
    name: "openship",
    gitProvider: "github",
    gitOwner: "oblien",
    gitRepo: "openship",
    gitBranch: "main",
    appTemplateId: null,
    releaseSource: null,
    activeDeploymentId: "dep_live",
    ...over,
  }) as Project;

/** A commit upstream polled from the project's current source. */
const commitUpstream = (p: Project, latestSha: string | null): UpstreamDrift => ({
  supported: true,
  mode: "commit",
  key: commitSourceKey(p),
  latestSha,
  latestMessage: "support force on release",
});

beforeEach(() => {
  for (const fn of Object.values({ ...deploymentRepo, ...serviceRepo })) fn.mockReset();
  deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1" });
  deploymentRepo.listInFlightByProject.mockResolvedValue([]);
  serviceRepo.listByProject.mockResolvedValue([]);
  serviceRepo.listByDeployment.mockResolvedValue([]);
  compareCommits.mockReset();
  const manifests: Record<string, unknown> = {
    "turbo.json": { globalDependencies: ["config/**"] },
    "package.json": { workspaces: ["services/*", "packages/*"] },
    "services/backend/package.json": { name: "backend" },
    "services/client/package.json": { name: "client", dependencies: { ui: "workspace:*" } },
    "services/worker/package.json": { name: "worker" },
    "packages/ui/package.json": { name: "ui", dependencies: { theme: "workspace:*" } },
    "packages/theme/package.json": { name: "theme" },
  };
  impactIO.read.mockReset().mockImplementation(async (_ctx, _owner, _repo, path) => {
    if (!(path in manifests)) throw Object.assign(new Error("Not found"), { status: 404 });
    return { content: JSON.stringify(manifests[path]), size: 100 };
  });
  impactIO.tree.mockReset().mockResolvedValue(Object.keys(manifests).map(path => ({ path, type: "file" })));
});

describe("commit drift — the deployed side is live", () => {
  it("previews the same scoped update it will admit, and fails closed if the live base or diff changes", async () => {
    const project = gitProject({ framework: "docker-compose", composePath: "infra/compose.yaml" });
    const active = { id: "dep_live", projectId: project.id, organizationId: project.organizationId, commitSha: SHIPPED };
    deploymentRepo.findById.mockResolvedValue(active);
    serviceRepo.listByProject.mockResolvedValue([
      { id: "1", name: "web", enabled: true, kind: "compose", build: "../web" },
      { id: "disabled", name: "disabled", enabled: false, kind: "compose", build: "../web" },
      { id: "2", name: "api", enabled: true, kind: "compose", build: "../api" },
      { id: "3", name: "db", enabled: true, kind: "compose", image: "postgres:16" },
    ]);
    const files = ["web/index.html", "web/index.html", "web/style.css"];
    compareCommits.mockResolvedValue({ files, truncated: false });
    const status = await evaluateDrift(project, commitUpstream(project, NEWER), {} as never, true);
    expect(compareCommits).toHaveBeenCalledTimes(1);
    if (!status.supported || status.mode !== "commit") throw new Error("Expected commit status");
    expect(status.changes).toEqual({
      scope: "services", fileCount: 2, builds: ["web"], updateRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const request = { smartRoute: true, commitSha: NEWER, updateRevision: status.changes!.updateRevision };
    const trigger = () => resolveSmartRoute({} as never, project, request);
    await expect(trigger()).resolves.toEqual({
      forceAll: false, serviceIds: ["1", "3"], changedPaths: ["web/index.html", "web/style.css"],
    });
    expect(compareCommits).toHaveBeenLastCalledWith({}, "oblien", "openship", SHIPPED, NEWER);
    deploymentRepo.findById.mockResolvedValueOnce({ ...active, commitSha: "e".repeat(40) });
    await expect(trigger()).rejects.toMatchObject({ code: "UPDATE_SCOPE_CHANGED" });
    deploymentRepo.findById.mockResolvedValueOnce({ ...active, organizationId: "another-org" });
    await expect(trigger()).rejects.toMatchObject({ code: "UPDATE_SCOPE_CHANGED" });
    compareCommits.mockResolvedValueOnce({ files: [...files, "api/service.ts"], truncated: false });
    await expect(trigger()).rejects.toMatchObject({ code: "UPDATE_SCOPE_CHANGED" });
    compareCommits.mockResolvedValue({ files, truncated: true });
    await expect(trigger()).rejects.toMatchObject({ code: "UPDATE_SCOPE_CHANGED" });
    const incomplete = await evaluateDrift(project, commitUpstream(project, NEWER), {} as never, true);
    expect(incomplete).not.toHaveProperty("changes");
    await expect(resolveSmartRoute({} as never, project, { smartRoute: true, commitSha: NEWER }))
      .resolves.toMatchObject({ forceAll: true });
    compareCommits.mockClear();
    await expect(resolveSmartRoute({} as never, project, { forceAll: true, commitSha: NEWER }))
      .resolves.toMatchObject({ forceAll: true });
    expect(compareCommits).not.toHaveBeenCalled();
  });

  it.each(["", "services/client"])(
    "previews and admits direct changes plus transitive workspace consumers at '%s'",
    async (rootDirectory) => {
      const project = gitProject({ framework: "monorepo", rootDirectory });
      deploymentRepo.findById.mockResolvedValue({
        id: "dep_live", projectId: project.id, organizationId: project.organizationId, commitSha: SHIPPED,
      });
      serviceRepo.listByProject.mockResolvedValue(["backend", "client", "worker"].map(name => ({
        id: name, name, enabled: true, kind: "monorepo", rootDirectory: "services/" + name,
      })));
      const files = ["services/backend/index.ts", "packages/theme/colors.ts"];
      compareCommits.mockResolvedValue({ files, truncated: false });
      const status = await evaluateDrift(project, commitUpstream(project, NEWER), {} as never, true);
      if (!status.supported || status.mode !== "commit") throw new Error("Expected commit status");
      expect(status.changes).toMatchObject({
        scope: "services", builds: ["backend", "client"], fileCount: 2, updateRevision: expect.any(String),
      });
      const request = { smartRoute: true, commitSha: NEWER, updateRevision: status.changes!.updateRevision };
      await expect(resolveSmartRoute({} as never, project, request)).resolves.toEqual({
        forceAll: false, serviceIds: ["backend", "client"], changedPaths: files,
      });
      // A partial graph must invalidate the displayed scope, never omit a consumer.
      impactIO.tree.mockRejectedValueOnce(new Error("Unavailable workspace catalog"));
      await expect(resolveSmartRoute({} as never, project, request))
        .rejects.toMatchObject({ code: "UPDATE_SCOPE_CHANGED" });
    },
  );

  it.each(["services/backend", ""])(
    "honors Turbo global inputs in the preview and manual update at root '%s'",
    async (rootDirectory) => {
      const project = gitProject({ framework: "monorepo", rootDirectory });
      deploymentRepo.findById.mockResolvedValue({
        id: "dep_live", projectId: project.id, organizationId: project.organizationId, commitSha: SHIPPED,
      });
      serviceRepo.listByProject.mockResolvedValue(["backend", "client"].map(name => ({
        id: name, name, enabled: true, kind: "monorepo", rootDirectory: "services/" + name,
      })));
      const preview = () => evaluateDrift(project, commitUpstream(project, NEWER), {} as never, true);
      const app = "services/backend/index.ts";
      compareCommits.mockResolvedValue({ files: [app], truncated: false });
      const status = await preview();
      if (!status.supported || status.mode !== "commit") throw new Error("Expected commit status");
      expect(status.changes?.builds).toEqual(["backend"]);
      const updateRevision = status.changes?.updateRevision;
      expect(updateRevision).toBeDefined();
      const request = { smartRoute: true, commitSha: NEWER };
      for (const files of [["config/app.json"], ["config/app.json", app]]) {
        compareCommits.mockResolvedValue({ files, truncated: false });
        const global = await preview();
        expect(global).toMatchObject({ behind: true, changes: { scope: "all", builds: [] } });
        await expect(resolveSmartRoute({} as never, project, { ...request, updateRevision }))
          .rejects.toMatchObject({ code: "UPDATE_SCOPE_CHANGED" });
        await expect(resolveSmartRoute({} as never, project, request))
          .resolves.toMatchObject({ forceAll: true, changedPaths: files });
      }
    },
  );

  it("ignores commits outside the project root (#637)", async () => {
    const p = gitProject({ rootDirectory: "services/backend" });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
    compareCommits.mockResolvedValue({
      files: ["services/client/page.tsx"],
      truncated: false,
    });

    expect(await evaluateDrift(p, commitUpstream(p, NEWER), {} as never)).toMatchObject({
      behind: false,
    });
    expect(compareCommits).toHaveBeenCalledWith({}, "oblien", "openship", SHIPPED, NEWER);
  });

  it("reports an update when the project root changed", async () => {
    const p = gitProject({ rootDirectory: "services/backend" });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
    compareCommits.mockResolvedValue({
      files: ["services/backend/src/index.ts"],
      truncated: false,
    });

    expect(await evaluateDrift(p, commitUpstream(p, NEWER), {} as never)).toMatchObject({
      behind: true,
    });
  });

  it.each(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"])(
    "keeps repository-wide build input %s actionable",
    async (file) => {
      const p = gitProject({ rootDirectory: "services/backend" });
      deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
      compareCommits.mockResolvedValue({ files: [file], truncated: false });

      expect(await evaluateDrift(p, commitUpstream(p, NEWER), {} as never)).toMatchObject({
        behind: true,
      });
    },
  );

  it("keeps configured shared-package changes actionable", async () => {
    const p = gitProject({
      rootDirectory: "services/backend",
      monorepoSharedPaths: ["packages/shared"],
    });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
    compareCommits.mockResolvedValue({
      files: ["packages/shared/index.ts"],
      truncated: false,
    });

    expect(await evaluateDrift(p, commitUpstream(p, NEWER), {} as never)).toMatchObject({
      behind: true,
    });
  });

  it("keeps the update actionable when GitHub truncates the changed-file list", async () => {
    const p = gitProject({ rootDirectory: "services/backend" });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
    compareCommits.mockResolvedValue({
      files: ["services/client/page.tsx"],
      truncated: true,
    });

    expect(await evaluateDrift(p, commitUpstream(p, NEWER), {} as never)).toMatchObject({
      behind: true,
    });
  });

  it("reports no update once the deployment shipped the cached HEAD", async () => {
    // The exact reported case: the cached upstream is old (polled while an older
    // release was live), but the project has since deployed that very commit.
    const p = gitProject();
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: NEWER });

    const status = await evaluateDrift(p, commitUpstream(p, NEWER));

    expect(status).toMatchObject({ supported: true, mode: "commit", behind: false });
  });

  it("gives opposite verdicts for the same cached upstream as the active deployment moves", async () => {
    // Nothing about the cache changes between these two calls — only which
    // deployment is active. If the deployed side were ever cached, this is the
    // assertion that would fail, and the operator would see the stale banner.
    const p = gitProject();
    const upstream = commitUpstream(p, NEWER);

    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
    const before = await evaluateDrift(p, upstream);

    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: NEWER });
    const after = await evaluateDrift(p, upstream);

    expect(before).toMatchObject({ behind: true, deployedSha: SHIPPED });
    expect(after).toMatchObject({ behind: false, deployedSha: NEWER });
  });

  it("does not invent an update for a manual rebuild of the current commit", async () => {
    const p = gitProject();
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: p.id, organizationId: p.organizationId, commitSha: NEWER });
    deploymentRepo.listInFlightByProject.mockResolvedValue([{ id: "dep_rebuild", commitSha: NEWER, trigger: "manual" }]);
    expect(await evaluateDrift(p, commitUpstream(p, NEWER))).toMatchObject({
      behind: false, latestInProgress: false, inProgressDeploymentId: "dep_rebuild",
    });
  });

  it("reads an abbreviated deployed sha as the same commit, not a new one", async () => {
    // The reported case: `POST /deployments` accepts any ref as `commitSha` (an
    // `openship deploy --commit 1314074`, an MCP call, a CI script), git checks it
    // out, and the row keeps the abbreviation. Compared by bytes against the
    // 40-char HEAD it is a second commit forever — and since both sides render
    // slice(0, 7), the operator was told "new commit 1314074 available — you're
    // deployed on 1314074".
    const p = gitProject();
    deploymentRepo.findById.mockResolvedValue({
      id: "dep_live", projectId: "proj_1", organizationId: "org_1",
      commitSha: SHIPPED.slice(0, 7),
    });

    const status = await evaluateDrift(p, commitUpstream(p, SHIPPED));

    expect(status).toMatchObject({ behind: false });
    // A genuinely newer HEAD still reports drift against that same short row.
    expect(await evaluateDrift(p, commitUpstream(p, NEWER))).toMatchObject({ behind: true });
  });

  it("claims nothing when the deployed ref is a tag we cannot compare by value", async () => {
    const p = gitProject();
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: "v0.6.5" });

    expect(await evaluateDrift(p, commitUpstream(p, NEWER))).toMatchObject({ behind: false });
  });

  it("suppresses the nudge while the newest commit is already deploying", async () => {
    const p = gitProject();
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });
    deploymentRepo.listInFlightByProject.mockResolvedValue([{ id: "dep_building", commitSha: NEWER }]);

    const status = await evaluateDrift(p, commitUpstream(p, NEWER));

    expect(status).toMatchObject({ behind: true, latestInProgress: true });
    expect(deploymentRepo.listInFlightByProject).toHaveBeenCalledWith("proj_1");
  });

  it("claims nothing when the remote HEAD could not be resolved", async () => {
    const p = gitProject();
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });

    const status = await evaluateDrift(p, commitUpstream(p, null));

    expect(status).toMatchObject({ behind: false, latestSha: null });
  });

  it("claims nothing when the project has never deployed", async () => {
    const p = gitProject({ activeDeploymentId: null });

    const status = await evaluateDrift(p, commitUpstream(p, NEWER));

    expect(status).toMatchObject({ behind: false, deployedSha: null });
    expect(deploymentRepo.findById).not.toHaveBeenCalled();
  });
});

describe("cache keys — a repointed source is a miss, not stale drift", () => {
  it("ignores a HEAD polled for a different branch", async () => {
    const polledOn = gitProject({ gitBranch: "main" });
    const upstream = commitUpstream(polledOn, NEWER);
    // Operator repoints the project at a release branch. `main`'s HEAD says
    // nothing about it, and no invalidation call ran — the key mismatch is what
    // keeps this honest.
    const now = gitProject({ gitBranch: "release/0.6" });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });

    const status = await evaluateDrift(now, upstream);

    expect(status).toMatchObject({ behind: false, latestSha: null, branch: "release/0.6" });
    // …and no half-truth rides along: the message belonged to the other branch.
    expect(status).toMatchObject({ latestMessage: null });
  });

  it("ignores a HEAD polled for a different repo", async () => {
    const upstream = commitUpstream(gitProject(), NEWER);
    const now = gitProject({ gitRepo: "openship-fork" });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", commitSha: SHIPPED });

    expect(await evaluateDrift(now, upstream)).toMatchObject({ behind: false, latestSha: null });
  });

  it("ignores a version polled from a different release source", async () => {
    const polledOn = gitProject({
      gitProvider: "release",
      releaseSource: { mode: "github", repo: "oblien/openship" } as never,
    });
    const upstream: UpstreamDrift = {
      supported: true,
      mode: "release",
      key: releaseSourceKey(polledOn),
      latestVersion: "0.6.0",
      pinned: false,
    };
    const now = gitProject({
      gitProvider: "release",
      releaseSource: { mode: "github", repo: "someone/else" } as never,
    });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", releaseVersion: "0.5.0" });

    expect(await evaluateDrift(now, upstream)).toMatchObject({
      behind: false,
      latestVersion: null,
    });
  });

  it("still reports real release drift when the source matches", async () => {
    const p = gitProject({
      gitProvider: "release",
      releaseSource: { mode: "github", repo: "oblien/openship" } as never,
    });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: "proj_1", organizationId: "org_1", releaseVersion: "0.5.0" });

    const status = await evaluateDrift(p, {
      supported: true,
      mode: "release",
      key: releaseSourceKey(p),
      latestVersion: "0.6.0",
      pinned: false,
    });

    expect(status).toMatchObject({
      behind: true,
      currentVersion: "0.5.0",
      latestVersion: "0.6.0",
    });
  });

  it("tracks a matching release while it deploys and an update through cleanup", async () => {
    const p = gitProject({ gitProvider: "release", releaseSource: { mode: "github", repo: "oblien/openship" } as never });
    const upstream: UpstreamDrift = { supported: true, mode: "release", key: releaseSourceKey(p), latestVersion: "0.6.0", pinned: false };
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: p.id, organizationId: p.organizationId, releaseVersion: "0.5.0" });
    deploymentRepo.listInFlightByProject.mockResolvedValue([{ id: "dep_release", releaseVersion: "0.6.0", trigger: "webhook" }]);
    expect(await evaluateDrift(p, upstream)).toMatchObject({ behind: true, latestInProgress: true, inProgressDeploymentId: "dep_release" });
    deploymentRepo.findById.mockResolvedValue({ id: "dep_live", projectId: p.id, organizationId: p.organizationId, releaseVersion: "0.6.0" });
    deploymentRepo.listInFlightByProject.mockResolvedValue([{ id: "dep_release", releaseVersion: "0.6.0", trigger: "update", status: "ready" }]);
    expect(await evaluateDrift(p, upstream)).toMatchObject({ behind: false, latestInProgress: true, inProgressDeploymentId: "dep_release" });
  });

  it("drops a cached row whose project changed drift shape entirely", async () => {
    // Repo removed (now an image-only app): a commit upstream can't be evaluated.
    const now = gitProject({ gitOwner: null, gitRepo: null });
    const upstream = commitUpstream(gitProject(), NEWER);

    expect(await evaluateDrift(now, upstream)).toEqual({ supported: false });
  });
});

describe("image drift — digests keyed by the ref they were polled for", () => {
  const imageProject = () => gitProject({ gitOwner: null, gitRepo: null });
  const svc = (over: Record<string, unknown> = {}) => ({
    id: "svc_1",
    name: "n8n",
    image: "n8nio/n8n:1.2",
    build: null,
    enabled: true,
    ...over,
  });

  it("reports drift when the tag resolves to a new digest", async () => {
    serviceRepo.listByProject.mockResolvedValue([svc()]);
    serviceRepo.listByDeployment.mockResolvedValue([
      { serviceId: "svc_1", imageRef: "n8nio/n8n:1.2", imageDigest: "sha256:old" },
    ]);

    const status = await evaluateDrift(imageProject(), {
      supported: true,
      mode: "image",
      digestByRef: { "n8nio/n8n:1.2": "sha256:new" },
    });

    expect(status).toMatchObject({ behind: true });
  });

  it("ignores a digest polled for a tag the service no longer uses", async () => {
    // Service retagged 1.2 → 1.3 and redeployed. The cached digest for 1.2 must
    // not be compared against 1.3's running digest, or the app reads as behind
    // forever.
    serviceRepo.listByProject.mockResolvedValue([svc({ image: "n8nio/n8n:1.3" })]);
    serviceRepo.listByDeployment.mockResolvedValue([
      { serviceId: "svc_1", imageRef: "n8nio/n8n:1.3", imageDigest: "sha256:onethree" },
    ]);

    const status = await evaluateDrift(imageProject(), {
      supported: true,
      mode: "image",
      digestByRef: { "n8nio/n8n:1.2": "sha256:onetwo" },
    });

    expect(status).toMatchObject({ behind: false });
    expect(status).toMatchObject({ services: [expect.objectContaining({ latestDigest: null })] });
  });

  it("sees a service added since the poll, and claims no drift for it", async () => {
    serviceRepo.listByProject.mockResolvedValue([
      svc(),
      svc({ id: "svc_2", name: "worker", image: "n8nio/n8n:1.9" }),
    ]);
    serviceRepo.listByDeployment.mockResolvedValue([
      { serviceId: "svc_1", imageRef: "n8nio/n8n:1.2", imageDigest: "sha256:same" },
    ]);

    const status = await evaluateDrift(imageProject(), {
      supported: true,
      mode: "image",
      digestByRef: { "n8nio/n8n:1.2": "sha256:same" },
    });

    expect(status).toMatchObject({ supported: true, behind: false });
    expect((status as { services: unknown[] }).services).toHaveLength(2);
  });

  it.each(["queued", "building", "deploying", "ready", "cancelled"])(
    "keeps an image update busy while the admission query reports %s work in flight",
    async (status) => {
      serviceRepo.listByProject.mockResolvedValue([svc()]);
      serviceRepo.listByDeployment.mockResolvedValue([
        { serviceId: "svc_1", imageRef: "n8nio/n8n:1.2", imageDigest: "sha256:old" },
      ]);
      const upstream: UpstreamDrift = {
        supported: true, mode: "image", digestByRef: { "n8nio/n8n:1.2": "sha256:new" },
      };
      deploymentRepo.listInFlightByProject.mockResolvedValue([
        { id: "dep_update", status, trigger: "update" },
      ]);
      expect(await evaluateDrift(imageProject(), upstream)).toMatchObject({
        behind: true, latestInProgress: true, inProgressDeploymentId: "dep_update",
      });
      // The same cached upstream after the worker releases its execution lease.
      deploymentRepo.listInFlightByProject.mockResolvedValue([]);
      expect(await evaluateDrift(imageProject(), upstream)).toMatchObject({
        behind: true, latestInProgress: false, inProgressDeploymentId: null,
      });
    },
  );

  it("retains image progress after cutover removes the drift, until cleanup finishes", async () => {
    serviceRepo.listByProject.mockResolvedValue([svc()]);
    serviceRepo.listByDeployment.mockResolvedValue([
      { serviceId: "svc_1", imageRef: "n8nio/n8n:1.2", imageDigest: "sha256:new" },
    ]);
    deploymentRepo.listInFlightByProject.mockResolvedValue([
      { id: "dep_update", status: "ready", trigger: "update" },
    ]);
    expect(await evaluateDrift(imageProject(), {
      supported: true, mode: "image", digestByRef: { "n8nio/n8n:1.2": "sha256:new" },
    })).toMatchObject({ behind: false, latestInProgress: true, inProgressDeploymentId: "dep_update" });
  });

  it("reports another deployment's lock without claiming it is updating the images", async () => {
    serviceRepo.listByProject.mockResolvedValue([svc()]);
    deploymentRepo.listInFlightByProject.mockResolvedValue([
      { id: "dep_manual", status: "building", trigger: "manual" },
    ]);
    expect(await evaluateDrift(imageProject(), {
      supported: true, mode: "image", digestByRef: { "n8nio/n8n:1.2": "sha256:new" },
    })).toMatchObject({ latestInProgress: false, inProgressDeploymentId: "dep_manual" });
  });

  it("becomes unsupported when the project has no image services left", async () => {
    serviceRepo.listByProject.mockResolvedValue([svc({ build: { context: "." }, image: null })]);

    const status = await evaluateDrift(imageProject(), {
      supported: true,
      mode: "image",
      digestByRef: { "n8nio/n8n:1.2": "sha256:new" },
    });

    expect(status).toEqual({ supported: false });
  });
});
