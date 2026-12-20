import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "@repo/db";
import { publishBucket } from "../src/publish-store";
import { reclaimProjectPublishes, recoverDeletedPublishes } from "../src/engine/modules/deployments/publish-retention";

const mocks = vi.hoisted(() => ({
  candidates: vi.fn(), live: vi.fn(), project: vi.fn(), latest: vi.fn(), lock: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  db: { query: { project: { findFirst: mocks.project } } },
  repos: {
    deployment: { listForRetention: mocks.candidates, listUnsettledByProject: mocks.live, findLatestByProject: mocks.latest },
    service: { listByDeployment: async () => [] },
  },
}));
vi.mock("../src/engine/lib/project-runtime-lock", () => ({ withProjectStateLock: mocks.lock }));
vi.mock("../src/engine/modules/deployments/release-retention", () => ({ resolveRollbackWindow: async () => 1 }));

let root: string;
let bucket: string;
const project = { id: "reports", organizationId: "org", activeDeploymentId: "current" } as Project;
const digest = "a".repeat(64);
async function release(id: string, status: string, suffix: string) {
  const localPath = join(bucket, digest + "-" + suffix, "context");
  await mkdir(localPath, { recursive: true });
  return { id, projectId: project.id, organizationId: project.organizationId, status,
    meta: { localPath, uploadedArtifact: { digest } } };
}

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "publish-retention-"));
  vi.stubEnv("OPENSHIP_DATA_DIR", root);
  bucket = (await publishBucket(root, project.id, true))!;
  mocks.live.mockResolvedValue([]);
  mocks.lock.mockImplementation((_id, fn) => fn());
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

it("keeps shared, pinned, in-flight and rollback inputs until the last reference expires", async () => {
  const active = await release("current", "ready", "shared");
  const previous = await release("previous", "ready", "backup");
  const old = await release("old", "ready", "shared");
  const failed = await release("failed", "failed", "failed");
  const queued = await release("queued", "queued", "queued");
  const pinned = await release("pin", "ready", "pinned");
  mocks.candidates.mockResolvedValue([active, previous, old, { ...pinned, pinned: true }]);
  mocks.live.mockResolvedValue([queued]);
  await reclaimProjectPublishes(project);
  for (const row of [active, previous, queued, pinned]) await access(row.meta.localPath);
  await expect(access(failed.meta.localPath)).rejects.toMatchObject({ code: "ENOENT" });
  mocks.live.mockResolvedValue([]);
  mocks.candidates.mockResolvedValue([previous, pinned, old]);
  await reclaimProjectPublishes({ ...project, activeDeploymentId: previous.id });
  for (const row of [queued, old]) await expect(access(row.meta.localPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not collect on incomplete or conflicting ownership inventory", async () => {
  const active = await release("current", "ready", "shared");
  const orphan = await release("failed", "failed", "orphan");
  mocks.candidates.mockResolvedValue([{ ...active, organizationId: "other" }]);
  await reclaimProjectPublishes(project);
  mocks.candidates.mockResolvedValue([active]);
  mocks.live.mockRejectedValue(new Error("offline"));
  await expect(reclaimProjectPublishes(project)).rejects.toThrow("offline");
  await access(orphan.meta.localPath);
});

it("recovers interrupted teardown only when both project and deployments are absent under lock", async () => {
  await release("failed", "failed", "orphan");
  mocks.project.mockResolvedValueOnce(project);
  await recoverDeletedPublishes();
  await access(bucket);
  mocks.latest.mockResolvedValueOnce({ id: "remaining" });
  await recoverDeletedPublishes();
  await access(bucket);
  await recoverDeletedPublishes();
  expect(mocks.lock).toHaveBeenCalledWith(project.id, expect.any(Function));
  await expect(access(bucket)).rejects.toMatchObject({ code: "ENOENT" });
});
