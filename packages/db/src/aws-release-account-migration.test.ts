import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("upgrades both AWS release schemas and keeps existing server and AWS destinations", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE credential (id text PRIMARY KEY);
      CREATE TABLE project (id text PRIMARY KEY, server_id text, workspace_id text, cluster_id text);
      INSERT INTO credential VALUES ('account');
      INSERT INTO project (id, server_id) VALUES ('on-server', 'server');`);
    await db.exec(await readFile(new URL("../drizzle/0257_aws_release_destination.sql", import.meta.url), "utf8"));
    await db.exec(`INSERT INTO project (id, aws_release) VALUES ('on-aws', '{"credentialId":"account"}');`);

    const upgrade = await readFile(new URL("../drizzle/0258_aws_release_account_binding.sql", import.meta.url), "utf8");
    await db.exec(upgrade);
    await db.exec(upgrade); // The later variant of 0255 already had both constraints.
    expect((await db.query("SELECT id, server_id, aws_credential_id FROM project ORDER BY id")).rows).toEqual([
      { id: "on-aws", server_id: null, aws_credential_id: "account" },
      { id: "on-server", server_id: "server", aws_credential_id: null },
    ]);
    await expect(db.exec("DELETE FROM credential WHERE id = 'account'")).rejects.toMatchObject({ code: "23503" });
    await expect(db.exec("UPDATE project SET server_id = 'server' WHERE id = 'on-aws'")).rejects.toMatchObject({ code: "23514" });
  } finally {
    await db.close();
  }
});
