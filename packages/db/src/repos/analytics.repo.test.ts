import { expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "../schema";
import { createAnalyticsRepo } from "./analytics.repo";

it("overwrites a day's rollup, but not with a smaller one from a restarted edge", async () => {
  const client = new PGlite("memory://");
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  await client.exec("SET session_replication_role = replica;"); // skip server FK seeding
  const repo = createAnalyticsRepo(db);
  const key = { serverId: "s1", domain: "shop.example.com", day: "20261223" };

  const store = async (statuses: Record<string, number>) => {
    await repo.upsertGeo([{ ...key, visitors: 3, countries: {}, paths: {}, statuses }]);
    return (await repo.queryGeo(key))!.statuses;
  };

  // Older empty Lua tables can be serialized as arrays.
  await store([] as unknown as Record<string, number>);
  expect(await store({ "200": 27_557 })).toEqual({ "200": 27_557 });
  // A new status sorts anywhere, only the sum says which row is newer.
  expect(await store({ "200": 27_970, "404": 9 })).toEqual({ "200": 27_970, "404": 9 });
  expect(await store({ "200": 11 })).toEqual({ "200": 27_970, "404": 9 });
});

it("counts pruned rows without reading them back", async () => {
  const client = new PGlite("memory://");
  const deletes: string[] = [];
  const logQuery = (query: string) => void (query.startsWith("delete") && deletes.push(query));
  const db = drizzle(client, { schema, logger: { logQuery } });
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  await client.exec("SET session_replication_role = replica;"); // skip server FK seeding
  const repo = createAnalyticsRepo(db);
  const site = { serverId: "s1", domain: "shop.example.com" };
  await db
    .insert(schema.serverAnalytics)
    .values([10, 11, 12].map((minute) => ({ ...site, minute, countries: { DE: 1 } })));
  await repo.upsertGeo(
    ["20260101", "20260102"].map((day) => ({
      ...site,
      day,
      visitors: 1,
      countries: {},
      paths: {},
      statuses: {},
    })),
  );

  expect(await repo.pruneBuckets(12)).toBe(2);
  expect(await repo.pruneBuckets(12)).toBe(0);
  expect(await repo.pruneGeo("20260102")).toBe(1);
  expect(await repo.pruneGeo("20260102")).toBe(0);
  expect(deletes).toHaveLength(4);
  for (const query of deletes) expect(query).not.toContain("returning");
});
