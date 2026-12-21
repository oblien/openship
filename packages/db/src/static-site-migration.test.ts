import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("keeps one site across spaces and protects the account until the site is removed", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE organization (id text PRIMARY KEY);
      CREATE TABLE cloud_workspace (id text PRIMARY KEY);
      INSERT INTO organization VALUES ('account'), ('other');
      INSERT INTO cloud_workspace VALUES ('first'), ('second');
    `);
    await db.exec(await readFile(new URL("../drizzle/0270_static_site.sql", import.meta.url), "utf8"));
    const insert = (org: string, workspace: string, hostname: string) =>
      db.query(`INSERT INTO static_site (organization_id, workspace_id, hostname, namespace, publisher_id, revision)
        VALUES ($1, $2, $3, 'os-static-publisher', 'vm', 'rev')`, [org, workspace, hostname]);
    await insert("account", "first", "first.opsh.io");
    await expect(insert("account", "second", "new.opsh.io")).rejects.toMatchObject({ code: "23505" });
    await expect(insert("other", "second", "first.opsh.io")).rejects.toMatchObject({ code: "23505" });
    await db.exec("DELETE FROM cloud_workspace WHERE id = 'first'");
    expect((await db.query("SELECT workspace_id, hostname FROM static_site")).rows)
      .toEqual([{ workspace_id: null, hostname: "first.opsh.io" }]);
    await expect(db.exec("DELETE FROM organization WHERE id = 'account'")).rejects.toMatchObject({ code: "23503" });
    await db.exec("DELETE FROM static_site; DELETE FROM organization WHERE id = 'account'");
  } finally {
    await db.close();
  }
}, 20_000);
