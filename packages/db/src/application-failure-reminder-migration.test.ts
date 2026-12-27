import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("preserves a legacy alert once per group, enforces ownership and removes retired projects", async () => {
  const client = new PGlite();
  try {
    await client.exec(`
      SET TIME ZONE INTERVAL '+03:00' HOUR TO MINUTE;
      CREATE TABLE project (id text PRIMARY KEY, organization_id text NOT NULL, UNIQUE (id, organization_id));
      CREATE TABLE notification_delivery (organization_id text, category text, payload jsonb, created_at timestamp);
      INSERT INTO project VALUES ('p', 'o');
      INSERT INTO notification_delivery
        SELECT org, category, jsonb_build_object('resourceId','p','journey',
                 CASE WHEN code = 'long_path' THEN 'GET /' || repeat('x', 159) ELSE 'checkout' END,
                 'code',code,'level','error'),
               localtimestamp - age_minutes * interval '1 minute'
        FROM (VALUES ('o','application.failure','timeout',4), ('o','application.failure','timeout',4),
                     ('o','application.failure','timeout',9), ('o','application.failure','expired',30),
                     ('o','application.failure','long_path',3), ('o','application.failure','future',-10),
                     ('other','application.failure','wrong_org',1), ('o','deploy.failed','unrelated',1))
          AS alerts(org, category, code, age_minutes);
    `);
    const migration = new URL("../drizzle/0272_application_failure_reminder.sql", import.meta.url);
    await client.exec(await readFile(migration, "utf8"));
    const result = await client.query(`
      SELECT organization_id, project_id, failure_key, streak, last_event_at = last_notified_at AS active,
        last_notified_at > now() - interval '5 minutes' AS newest FROM application_failure_reminder
    `);
    const expected = { organization_id: "o", project_id: "p", streak: 1, active: true, newest: true };
    expect(result.rows).toHaveLength(2);
    expect(result.rows).toContainEqual({ ...expected, failure_key: "error|checkout|timeout" });
    expect(result.rows).toContainEqual({ ...expected, failure_key: `error|GET /${"x".repeat(159)}|long_path` });
    await expect(client.exec("UPDATE application_failure_reminder SET organization_id = 'other'"))
      .rejects.toMatchObject({ code: "23503" });
    await client.exec("DELETE FROM project");
    expect((await client.query("SELECT * FROM application_failure_reminder")).rows).toHaveLength(0);
  } finally {
    await client.close();
  }
}, 20_000);
