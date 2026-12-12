import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("retains each Cloudflare identity, secret, grant and destination when account labels collide", async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE organization (id text PRIMARY KEY);
      INSERT INTO organization VALUES ('team'), ('other');`);
    await db.exec(await readFile(new URL("../drizzle/0108_credential.sql", import.meta.url), "utf8"));
    await db.exec(`INSERT INTO credential (id, organization_id, provider, name, public_fields, secrets_enc) VALUES
      ('dns', 'team', 'cloudflare', 'Production', '{"dnsAccess":"discovery"}', 'envelope1'),
      ('second', 'team', 'cloudflare', 'Production (2)', '{}', 'envelope2'),
      ('worker', 'team', 'cloudflare-workers', 'Production', '{"accountId":"original","readBilling":"on"}', 'envelope3'),
      ('another', 'other', 'cloudflare-workers', 'Production', '{}', 'envelope4');
      CREATE TABLE destination (credential_id text REFERENCES credential(id));
      INSERT INTO destination VALUES ('worker');`);
    const upgrade = await readFile(new URL("../drizzle/0260_cloudflare_account_services.sql", import.meta.url), "utf8");
    await db.exec(upgrade);
    await db.exec(upgrade);
    expect((await db.query("SELECT name, provider, public_fields, secrets_enc FROM credential JOIN destination ON credential.id = destination.credential_id")).rows)
      .toEqual([{ name: "Production (3)", provider: "cloudflare", secrets_enc: "envelope3",
        public_fields: { accountId: "original", readBilling: "on", manageDns: "off", manageWorkers: "on" } }]);
    expect((await db.query("SELECT name FROM credential WHERE id = 'another'")).rows).toEqual([{ name: "Production" }]);
    expect((await db.query("SELECT public_fields FROM credential WHERE id = 'dns'")).rows).toEqual([{ public_fields: { dnsAccess: "discovery" } }]);
  } finally {
    await db.close();
  }
});
