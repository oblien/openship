import { describe, it, expect, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as schema from "../schema";
import { createDeploymentRepo } from "./deployment.repo";
import { createEncryption } from "../encryption";
import { createServiceDeploymentRepo } from "./service-deployment.repo";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

/**
 * "What was service X actually running in that release?"
 *
 * A deploy only rebuilds what changed, so a release's own rows do NOT always
 * name an image for every service: an untouched service carries its previous one
 * forward, and a smart-deploy `skipped` row records none. A rollback that reads
 * only the target's rows would therefore rebuild services whose image is already
 * sitting on the host — which is the whole cost it exists to avoid.
 */
async function fresh() {
  const client = new PGlite("memory://");
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  // Seed rows without the full org→project→service chain.
  await client.exec("SET session_replication_role = replica;");
  return { client, db, repo: createServiceDeploymentRepo(db) };
}

const PROJECT = "proj_1";
let ctx: Awaited<ReturnType<typeof fresh>>;

/** service rows, so the repo's join can scope by project. */
async function seedServices(names: string[]) {
  for (const name of names) {
    await ctx.db.insert(schema.service).values({
      id: `svc_${name}`,
      projectId: PROJECT,
      name,
      kind: "compose",
    });
  }
}

async function seedRow(opts: {
  deploymentId: string;
  service: string;
  imageRef?: string | null;
  imageDigest?: string;
  status?: string;
  minutesAgo: number;
}) {
  await ctx.db.insert(schema.serviceDeployment).values({
    id: `sd_${opts.deploymentId}_${opts.service}`,
    deploymentId: opts.deploymentId,
    serviceId: `svc_${opts.service}`,
    serviceName: opts.service,
    status: opts.status ?? "success",
    imageRef: opts.imageRef ?? null,
    imageDigest: opts.imageDigest,
    createdAt: new Date(Date.now() - opts.minutesAgo * 60_000),
  });
}

beforeEach(async () => {
  ctx = await fresh();
  await seedServices(["web", "api", "db"]);
});

describe("effectiveImagesAsOf", () => {
  it("resolves the newest image at-or-before the given moment, per service", async () => {
    // d1 built everything; d2 rebuilt only `web`.
    await seedRow({ deploymentId: "d1", service: "web", imageRef: "web:1", minutesAgo: 30 });
    await seedRow({ deploymentId: "d1", service: "api", imageRef: "api:1", imageDigest: "api@sha256:abc", minutesAgo: 30 });
    await seedRow({ deploymentId: "d1", service: "db", imageRef: "postgres:16", minutesAgo: 30 });
    await seedRow({ deploymentId: "d2", service: "web", imageRef: "web:2", minutesAgo: 10 });
    // `api` was skipped in d2 and recorded no image at all.
    await seedRow({ deploymentId: "d2", service: "api", status: "skipped", minutesAgo: 10 });

    const asOfD2 = await ctx.repo.effectiveImagesAsOf(PROJECT, new Date(Date.now() - 5 * 60_000));
    expect(asOfD2.get("svc_web")?.imageRef).toBe("web:2");
    // …but it was still RUNNING api:1 — the image d1 built, still on the host.
    expect(asOfD2.get("svc_api")).toMatchObject({ imageRef: "api:1", imageDigest: "api@sha256:abc" });
    expect(asOfD2.get("svc_db")?.imageRef).toBe("postgres:16");
  });

  it("finds other projects by historical digest even after a newer release carries the service forward", async () => {
    const digest = "example.com/api@sha256:" + "a".repeat(64);
    const repo = createDeploymentRepo(ctx.db, createEncryption("retention-test"));
    await ctx.db.insert(schema.project).values({
      id: PROJECT, organizationId: "org1", groupId: "group1", name: "App", slug: "app", activeDeploymentId: "newer",
    });
    for (const id of ["older", "newer"]) {
      await ctx.db.insert(schema.deployment).values({ id, projectId: PROJECT, organizationId: "org1", branch: "main", status: "ready" });
    }
    await seedRow({ deploymentId: "older", service: "api", imageRef: "api:v1", imageDigest: digest, minutesAgo: 5 });
    await seedRow({ deploymentId: "newer", service: "api", status: "skipped", minutesAgo: 1 });
    expect(await repo.otherProjectsReferencingImage("different-project", digest)).toMatchObject([{ id: PROJECT }]);
    expect(await repo.otherProjectsReferencingImage("different-project", digest.replace("@", ":prod@"))).toMatchObject([{ id: PROJECT }]);
    const backfill = readFileSync(resolve(MIGRATIONS_DIR, "0245_expired_registry_images.sql"), "utf8").split("--> statement-breakpoint").at(-1)!;
    await ctx.db.execute(sql.raw(backfill));
    expect((await repo.pendingRegistryCleanup(PROJECT)).map(row => row.id)).toEqual(["older"]);
    await repo.settleRegistryCleanup("older", true);
    expect(await repo.pendingRegistryCleanup(PROJECT)).toEqual([]);
    await repo.settleRegistryCleanup("older", false);
    expect(await ctx.db.select().from(schema.deploymentRegistryCleanup)).toEqual([]);
    expect(await repo.hasRecordedComponentImage(["other:tag"], [digest.replace("example.com/api", "registry.example/alias")])).toBe(true);
    expect(await repo.hasRecordedComponentImage(["api:v1"], [])).toBe(true);
    expect(await repo.hasRecordedComponentImage(["other:tag"], [])).toBe(false);
    expect(await repo.otherProjectsReferencingImage(PROJECT, digest)).toEqual([]);
    expect(await repo.otherProjectsReferencingImage("different-project", "unrelated")).toEqual([]);
  });

  it("does not look FORWARD past the target release", async () => {
    await seedRow({ deploymentId: "d1", service: "web", imageRef: "web:1", minutesAgo: 30 });
    await seedRow({ deploymentId: "d2", service: "web", imageRef: "web:2", minutesAgo: 10 });

    // Restoring d1 must see web:1, not the newer web:2.
    const asOfD1 = await ctx.repo.effectiveImagesAsOf(PROJECT, new Date(Date.now() - 20 * 60_000));
    expect(asOfD1.get("svc_web")?.imageRef).toBe("web:1");
  });

  it("ignores rows that never recorded an image", async () => {
    await seedRow({ deploymentId: "d1", service: "web", status: "failure", minutesAgo: 30 });
    const asOf = await ctx.repo.effectiveImagesAsOf(PROJECT, new Date());
    expect(asOf.has("svc_web")).toBe(false);
  });

  it("scopes to the project", async () => {
    await ctx.db.insert(schema.service).values({
      id: "svc_other",
      projectId: "proj_other",
      name: "web",
      kind: "compose",
    });
    await ctx.db.insert(schema.serviceDeployment).values({
      id: "sd_other",
      deploymentId: "d_other",
      serviceId: "svc_other",
      serviceName: "web",
      status: "success",
      imageRef: "other:1",
    });
    const asOf = await ctx.repo.effectiveImagesAsOf(PROJECT, new Date());
    expect(asOf.has("svc_other")).toBe(false);
  });

  it("walks past an empty image to the last real one", async () => {
    await seedRow({ deploymentId: "d1", service: "web", imageRef: "web:1", minutesAgo: 30 });
    await seedRow({ deploymentId: "d2", service: "web", imageRef: "", minutesAgo: 10 });
    const asOf = await ctx.repo.effectiveImagesAsOf(PROJECT, new Date());
    expect(asOf.get("svc_web")?.imageRef).toBe("web:1");
  });
});

describe("newest row per service", () => {
  it("leaves older releases in the database", async () => {
    for (let release = 1; release <= 20; release++)
      for (const service of ["web", "api"])
        await seedRow({
          deploymentId: `d${release}`,
          service,
          imageRef: `${service}:${release}`,
          minutesAgo: 100 - release,
        });
    const query = vi.spyOn(ctx.client, "query");

    const images = await ctx.repo.effectiveImagesAsOf(PROJECT, new Date());
    const latest = await ctx.repo.latestByProject(PROJECT);

    expect(images.get("svc_web")).toEqual({
      imageRef: "web:20",
      imageDigest: null,
      serviceName: "web",
    });
    expect([...latest.keys()].sort()).toEqual(["svc_api", "svc_web"]);
    for (const service of ["web", "api"])
      expect(latest.get(`svc_${service}`)).toEqual(
        await ctx.db.query.serviceDeployment.findFirst({
          where: eq(schema.serviceDeployment.id, `sd_d20_${service}`),
        }),
      );
    // Two services, 20 releases each: both reads return one row per service.
    const [imageRows, latestRows] = await Promise.all(
      query.mock.results.slice(0, 2).map((result) => result.value),
    );
    expect(imageRows.rows).toHaveLength(2);
    expect(latestRows.rows).toHaveLength(2);
  });
});
