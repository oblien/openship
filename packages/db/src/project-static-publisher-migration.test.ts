import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("limits shared uploads without changing existing or built projects", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE project (id text PRIMARY KEY, organization_id text, deleted_at timestamp);
      INSERT INTO project VALUES ('built', 'org', null), ('app', 'org', null);
    `);
    await db.exec(await readFile(new URL("../drizzle/0270_project_static_publisher.sql", import.meta.url), "utf8"));
    expect((await db.query("SELECT id FROM project WHERE static_publisher_key IS NULL")).rows).toHaveLength(2);
    const insert = (id: string, org: string) => db.query(
      "INSERT INTO project (id, organization_id, static_publisher_key) VALUES ($1, $2, 'publisher')", [id, org],
    );
    await insert("first", "org");
    await expect(insert("second", "org")).rejects.toMatchObject({ code: "23505" });
    await insert("independent", "other");
    await db.exec("UPDATE project SET deleted_at = now() WHERE id = 'first'");
    await insert("second", "org");
  } finally {
    await db.close();
  }
}, 20_000);
