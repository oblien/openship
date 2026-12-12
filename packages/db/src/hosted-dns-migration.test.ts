import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it.each(["legacy", "current"])("preserves %s DNS ownership and allows workspace-scoped upserts", async (version) => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE project (id text, organization_id text, UNIQUE(id, organization_id));
      CREATE TABLE credential (id text, organization_id text, UNIQUE(organization_id, id));
      CREATE TABLE deployment (meta jsonb);
      INSERT INTO deployment VALUES ('{"awsPublication":{"domainSetup":{"phase":"failed","detail":"host: Failed query: INSERT params: private"}}}');
      INSERT INTO project VALUES ('project', 'org');
      INSERT INTO credential VALUES ('credential', 'org');`);
    const original = await readFile(new URL("../drizzle/0263_hosted_dns_records.sql", import.meta.url), "utf8");
    await db.exec(version === "legacy" ? original.replace('PRIMARY KEY ("organization_id", ', "PRIMARY KEY (") : original);
    const insert = `INSERT INTO hosted_dns_record VALUES
      ('org','project','app.example.org','target','credential','cloudflare','zone','example.org','record')`;
    await db.exec(insert);
    const upgrade = await readFile(new URL("../drizzle/0264_hosted_dns_ownership.sql", import.meta.url), "utf8");
    await db.exec(upgrade);
    await db.exec(upgrade);
    await db.exec(insert + " ON CONFLICT (organization_id,project_id,hostname,credential_id,zone_id) DO UPDATE SET target='updated'");
    expect((await db.query("SELECT target, record_id FROM hosted_dns_record")).rows).toEqual([{ target: "updated", record_id: "record" }]);
    expect((await db.query("SELECT meta #> '{awsPublication,domainSetup}' AS setup FROM deployment")).rows).toEqual([
      { setup: { phase: "failed", detail: expect.stringMatching(/^OpenShip.*Retry routing/) } },
    ]);
    await expect(db.exec("DELETE FROM credential")).rejects.toMatchObject({ code: "23503" });
    await db.exec("DELETE FROM project");
    expect((await db.query("SELECT * FROM hosted_dns_record")).rows).toEqual([]);
  } finally {
    await db.close();
  }
}, 90000);
