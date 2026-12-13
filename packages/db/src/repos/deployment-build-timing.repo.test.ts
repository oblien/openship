import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "../schema";
import { createEncryption } from "../encryption";
import { createDeploymentRepo } from "./deployment.repo";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");
const START = new Date("2026-09-24T10:00:00Z");
const client = new PGlite("memory://");
const db = drizzle(client, { schema });
const repo = createDeploymentRepo(db, createEncryption("repository-test-secret"));

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  await client.exec("SET session_replication_role = replica;");
});
afterAll(async () => {
  await client.close();
});
afterEach(() => vi.useRealTimers());

async function seed(id: string, startedAt: Date | null = START) {
  await db.insert(schema.deployment).values({
    id,
    projectId: id,
    organizationId: "org1",
    branch: "main",
    status: "building",
  });
  await db.insert(schema.buildSession).values({
    id: `session-${id}`,
    deploymentId: id,
    projectId: id,
    status: "building",
    startedAt,
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START.getTime() + 15_000);
}

it("retains an ambiguous Worker upload as intent until the version and routing are confirmed", async () => {
  const id = "worker-unconfirmed";
  await seed(id);
  const meta = { deployTarget: "cloudflare" };
  await repo.updateStatus(id, "deploying", { meta });
  const upload = { resource: "worker", revision: "revision-a" };
  const intent = { ...upload, stage: "uploading" as const };
  const denied = { ...upload, stage: "unconfirmed" as const };
  const pinned = { ...denied, versionId: "v1" };
  expect(await repo.recordWorkerProgress(id, "org1", undefined, intent)).toBe(true);
  expect(await repo.recordWorkerProgress(id, "org1", intent, denied)).toBe(true);
  expect(await repo.recordWorkerProgress(id, "org1", denied, pinned)).toBe(true);
  expect((await repo.findById(id))?.meta).toEqual({ ...meta, cloudflareProgress: pinned });
  const verified = { ...pinned, stage: "verified" as const };
  expect(await repo.recordWorkerProgress(id, "org1", pinned, verified)).toBe(true);
  expect((await repo.findById(id))?.meta).toEqual({
    ...meta,
    cloudflareProgress: verified,
    cloudflareUpload: upload,
  });
});

it("fences Worker intent, upload confirmation and consumer receipts", async () => {
  const id = "worker-upload";
  await seed(id);
  const upload = { resource: "worker", revision: "revision-a" };
  const intent = { ...upload, stage: "uploading" as const };
  const confirmed = { ...upload, stage: "configuring" as const };
  const start = () => repo.recordWorkerProgress(id, "org1", undefined, intent);
  expect(await start()).toBe(false);
  await repo.updateStatus(id, "deploying", { meta: { deployTarget: "aws" } });
  expect(await start()).toBe(false);
  const meta = { deployTarget: "cloudflare", branch: "main" };
  await repo.updateStatus(id, "deploying", { meta });
  expect(await repo.recordWorkerProgress(id, "another-org", undefined, intent)).toBe(false);
  expect(await start()).toBe(true);
  expect((await repo.findById(id))?.meta).toEqual({ ...meta, cloudflareProgress: intent });
  expect(
    await repo.recordWorkerProgress(id, "org1", intent, { ...confirmed, revision: "revision-b" }),
  ).toBe(false);
  expect(await repo.recordWorkerProgress(id, "org1", intent, confirmed)).toBe(true);
  const attached = {
    ...confirmed,
    versionId: "v1",
    consumers: { jobs: { id: "id", proof: "proof" } },
  };
  expect(await repo.recordWorkerProgress(id, "org1", confirmed, attached)).toBe(true);
  expect(
    await repo.recordWorkerProgress(id, "org1", attached, { ...attached, versionId: "v2" }),
  ).toBe(false);
  expect(await repo.recordWorkerProgress(id, "org1", attached, confirmed)).toBe(false);
  expect(await repo.recordWorkerProgress(id, "org1", confirmed, confirmed)).toBe(false);
  expect((await repo.findById(id))?.meta).toEqual({
    ...meta,
    cloudflareProgress: attached,
    cloudflareUpload: upload,
  });
  await repo.updateStatus(id, "failed");
  expect(await repo.recordWorkerProgress(id, "org1", attached, attached)).toBe(false);
});

it("returns an interrupted Worker change only while its reviewed deployment is still active", async () => {
  const id = "denied-change";
  await seed(id);
  const previous = { credentialId: "cf-test", kind: "node" as const };
  await db.insert(schema.project).values({
    id,
    organizationId: "org1",
    groupId: id,
    name: "Denied",
    slug: id,
    cloudflareRelease: previous,
    activeDeploymentId: "reviewed",
  });
  const change = {
    previous,
    next: { ...previous, wranglerEnv: "blue" },
    activeId: "reviewed",
    versionId: "v1",
    revision: "before",
  };
  const lookup = async (
    stage: string,
    activeId = "reviewed",
    status: "failed" | "deploying" = "failed",
  ) => {
    await repo.updateStatus(id, status, {
      meta: {
        deployTarget: "cloudflare",
        cloudflareRelease: previous,
        workerChange: { ...change, activeId },
        cloudflareProgress: { resource: "worker", revision: "after", stage },
      },
    });
    const saved = await repo.unfinishedWorkerConsumers("org1", id, "worker", "after");
    return saved && "failedChange" in saved ? saved.failedChange : undefined;
  };
  expect(await lookup("unverified", "reviewed", "deploying")).toBeUndefined();
  expect(await lookup("unverified")).toEqual(change);
  for (const stage of ["unconfirmed", "configuring", "activating", "verifying"])
    expect(await lookup(stage)).toEqual(change);
  expect(await lookup("uploading")).toBeUndefined();
  expect(await lookup("verified")).toBeUndefined();
  expect(await lookup("unverified", "outdated")).toBeUndefined();
  expect(await lookup("incomplete")).toBeUndefined();
});

it("commits a transferred secret together with its Worker publication or rolls both back", async () => {
  const id = "worker-transfer";
  const linkedWorker = { name: "worker", version: "v1", fingerprint: "a".repeat(64) };
  const next = { credentialId: "cf-test", kind: "node" as const, linkedWorker };
  const previous = { ...next, linkedWorker: { ...linkedWorker, secrets: ["MOVE"] } };
  const workerChange = {
    previous,
    next,
    activeId: "before",
    versionId: "v1",
    revision: "old",
    secretActions: [{ name: "MOVE", action: "manage" as const }],
  };
  const meta = { deployTarget: "cloudflare", cloudflareRelease: previous, workerChange };
  const value = createEncryption("repository-test-secret").encrypt("replacement");
  await db.insert(schema.project).values({
    id,
    organizationId: "org1",
    groupId: id,
    name: "Worker transfer",
    slug: id,
    cloudflareRelease: previous,
    activeDeploymentId: "before",
  });
  await db.insert(schema.deployment).values({
    id,
    projectId: id,
    organizationId: "org1",
    branch: "main",
    status: "deploying",
    envVars: { MOVE: value },
    meta: { ...meta, envPhases: { MOVE: "both" } },
  });
  const url = "https://worker.example.workers.dev";
  const publish = () =>
    repo.recordManagedPublication({
      id,
      projectId: id,
      organizationId: "org1",
      provider: "cloudflare",
      workerChange,
      url,
      receipt: { resource: "worker", revision: "new", url },
    });
  const project = () => db.query.project.findFirst({ where: eq(schema.project.id, id) });
  const defaults = () => db.select().from(schema.envVar).where(eq(schema.envVar.projectId, id));

  await expect(publish()).rejects.toThrow(/runtime-only/);
  expect(await project()).toMatchObject({
    activeDeploymentId: "before",
    cloudflareRelease: previous,
  });
  expect((await repo.findById(id))?.status).toBe("deploying");
  expect(await defaults()).toEqual([]);

  await repo.updateStatus(id, "deploying", { meta: { ...meta, envPhases: { MOVE: "runtime" } } });
  await publish();
  expect(await project()).toMatchObject({ activeDeploymentId: id, cloudflareRelease: next });
  expect(await defaults()).toMatchObject([
    { key: "MOVE", value, isSecret: true, phase: "runtime" },
  ]);
});

it("limits unfinished consumer receipts to the original project, credential and revision", async () => {
  const id = "consumer-recovery";
  await seed(id);
  await db.insert(schema.project).values({
    id,
    organizationId: "org1",
    groupId: "group",
    name: "Worker",
    slug: id,
    cloudflareRelease: { credentialId: "cf-1", kind: "node" },
  });
  const consumers = { jobs: { id: "consumer", proof: "proof" } };
  const progress = { resource: "worker", revision: "rev", consumers };
  const set = (stage: string, credentialId = "cf-1") =>
    repo.updateStatus(id, "failed", {
      meta: {
        deployTarget: "cloudflare",
        cloudflareRelease: { credentialId },
        cloudflareProgress: { ...progress, stage },
      },
    });
  const lookup = () => repo.unfinishedWorkerConsumers("org1", id, "worker", "rev");
  await set("configuring");
  expect(await lookup()).toEqual({ deploymentId: id, consumers });
  expect(await repo.unfinishedWorkerConsumers("org2", id, "worker", "rev")).toBeUndefined();
  expect(await repo.unfinishedWorkerConsumers("org1", "other", "worker", "rev")).toBeUndefined();
  expect(await repo.unfinishedWorkerConsumers("org1", id, "other", "rev")).toBeUndefined();
  expect(await repo.unfinishedWorkerConsumers("org1", id, "worker", "other")).toBeUndefined();
  await set("incomplete");
  expect(await lookup()).toEqual({ deploymentId: id, consumers });
  await set("incomplete", "cf-2");
  expect(await lookup()).toBeUndefined();
  await set("verified");
  expect(await lookup()).toBeUndefined();
});

describe("cancelled build timing (#919)", () => {
  it("pins the matching job's measured phase through replay and cancellation", async () => {
    const id = "provider-phase";
    await seed(id);
    await repo.updateStatus(id, "building", { meta: { deployTarget: "aws", buildPhaseStartedAt: null } });
    expect(await repo.recordAwsBuildId(id, "org1", "job")).toBe(true);
    expect(await repo.recordAwsBuildId(id, "org1", "job")).toBe(true);
    expect(await repo.recordAwsBuildId(id, "org1", "different-job")).toBe(false);
    const start = new Date(START.getTime() + 9000).toISOString();
    expect(await repo.recordBuildPhase(id, "org1", start, 111, "other")).toBe(false);
    expect(await repo.recordBuildPhase(id, "org1", start, null, "job")).toBe(true);
    expect(await repo.recordBuildPhase(id, "org1", start, 2123, "job")).toBe(true);
    expect(await repo.recordBuildPhase(id, "org1", start, null, "job")).toBe(false);
    await repo.cancelInFlight(id);
    expect((await repo.findById(id))?.buildDurationMs).toBe(2123);
    expect((await repo.findBuildSessionByDeploymentId(id))?.durationMs).toBe(2123);
  });

  it("excludes provisioning on cancellation before and during actual build work", async () => {
    for (const started of [false, true]) {
      const id = "cancel-phase-" + started;
      await seed(id);
      await repo.updateStatus(id, "building", { meta: { deployTarget: "aws", buildPhaseStartedAt: null } });
      if (started) await repo.recordBuildPhase(id, "org1", new Date(START.getTime() + 12000).toISOString(), null);
      await repo.cancelInFlight(id);
      expect((await repo.findBuildSessionByDeploymentId(id))?.durationMs).toBe(started ? 3000 : 0);
    }
  });

  it.each(["cancelInFlight", "updateStatus"] as const)(
    "%s records cancellation and its duration together without releasing the worker",
    async (method) => {
      await seed(method);
      const cancelled =
        method === "updateStatus"
          ? await repo.updateStatus(method, "cancelled")
          : await repo.cancelInFlight(method);
      expect(cancelled).toBe(true);
      expect(await repo.findBuildSessionByDeploymentId(method)).toMatchObject({
        status: "cancelled",
        durationMs: 15_000,
        finishedAt: null,
      });
      expect(await repo.hasLiveBuildExecution(method, method)).toBe(true);
    },
  );

  it("keeps one final duration across late handler/worker writes and preserves their logs", async () => {
    const id = "racing-writers";
    await seed(id);
    await repo.cancelInFlight(id);
    vi.setSystemTime(START.getTime() + 60_000);
    const logs = [{ timestamp: START.toISOString(), level: "info", message: "Cleanup finished" }];
    await Promise.all([
      repo.finishBuildSession(`session-${id}`, "cancelled", 60_000),
      repo.finishBuildSession(`session-${id}`, "cancelled", 0, logs),
      repo.finishBuildSession(`session-${id}`, "ready", 7000),
    ]);
    expect(await repo.findBuildSessionByDeploymentId(id)).toMatchObject({
      status: "cancelled",
      durationMs: 15_000,
      finishedAt: null,
      logs,
    });
    await repo.acknowledgeBuildExecutionFinished(`session-${id}`);
    expect(await repo.findBuildSessionByDeploymentId(id)).toMatchObject({ durationMs: 15_000 });
    expect(await repo.hasLiveBuildExecution(id, id)).toBe(false);
  });

  it("does not change a successful build's duration when a late cancel loses", async () => {
    const id = "ready-first";
    await seed(id);
    await repo.updateStatus(id, "ready");
    await repo.finishBuildSession(`session-${id}`, "ready", 2500);
    expect(await repo.cancelInFlight(id)).toBe(false);
    expect(await repo.findBuildSessionByDeploymentId(id)).toMatchObject({
      status: "ready",
      durationMs: 2500,
    });
  });

  it("records zero for an unstarted cancellation without inventing a start timestamp", async () => {
    const id = "unstarted";
    await seed(id, null);
    await repo.cancelInFlight(id);
    expect(await repo.findBuildSessionByDeploymentId(id)).toMatchObject({
      status: "cancelled",
      durationMs: 0,
      startedAt: null,
      finishedAt: null,
    });
  });

  it.each([false, true])(
    "salvages invalid logs without changing the result (cancelled: %s)",
    async (cancelled) => {
      const id = `invalid-logs-${cancelled}`;
      await seed(id);
      if (cancelled) await repo.cancelInFlight(id);
      else await repo.updateStatus(id, "ready");
      await repo.finishBuildSession(`session-${id}`, "ready", 4321, [
        { timestamp: START.toISOString(), level: "info", message: "invalid\u0000log" },
      ]);
      const row = await repo.findBuildSessionByDeploymentId(id);
      expect(row).toMatchObject({
        status: cancelled ? "cancelled" : "ready",
        durationMs: cancelled ? 15_000 : 4321,
        finishedAt: null,
      });
      expect(JSON.stringify(row?.logs)).toContain("Build logs could not be stored");
    },
  );

  it("rolls back the outcome if its timing write fails, allowing a consistent retry", async () => {
    const id = "transaction-failure";
    await seed(id);
    await client.exec(`
      CREATE FUNCTION reject_timing_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'temporary timing failure'; END $$;
      CREATE TRIGGER reject_timing_write BEFORE UPDATE ON build_session
      FOR EACH ROW EXECUTE FUNCTION reject_timing_write();
      ALTER TABLE build_session ENABLE ALWAYS TRIGGER reject_timing_write;
    `);
    try {
      await expect(repo.cancelInFlight(id)).rejects.toThrow();
      expect(await repo.findById(id)).toMatchObject({ status: "building" });
      expect(await repo.findBuildSessionByDeploymentId(id)).toMatchObject({
        status: "building",
        durationMs: null,
      });
    } finally {
      await client.exec(
        "DROP TRIGGER reject_timing_write ON build_session; DROP FUNCTION reject_timing_write();",
      );
    }
    expect(await repo.cancelInFlight(id)).toBe(true);
  });
});
