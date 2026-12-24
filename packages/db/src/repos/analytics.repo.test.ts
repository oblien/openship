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
