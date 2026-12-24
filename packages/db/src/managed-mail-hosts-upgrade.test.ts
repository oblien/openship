import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const migration = (name: string) =>
  readFileSync(new URL(`../drizzle/${name}.sql`, import.meta.url), "utf8");

it.each([false, true])(
  "upgrades the mail preview and preserves host ownership (populated: %s)",
  async (populated) => {
    const db = new PGlite();
    try {
      await db.exec(`
      CREATE TABLE organization (id text PRIMARY KEY);
      INSERT INTO organization VALUES ('owner');
      CREATE TABLE managed_mail_service (
        id text PRIMARY KEY,
        organization_id text NOT NULL UNIQUE REFERENCES organization(id) ON DELETE RESTRICT,
        engine text NOT NULL UNIQUE,
        placement text NOT NULL CHECK (placement IN ('standard', 'dedicated'))
      );
    `);
      if (populated) {
        await db.exec(
          "INSERT INTO managed_mail_service VALUES ('service', 'owner', 'engine-id', 'standard')",
        );
      }
      await db.exec(migration("0236_managed_mail_service"));
      const upgrade = () => db.transaction((tx) => tx.exec(migration("0237_shared_mail_hosts")));
      if (populated) {
        await expect(upgrade()).rejects.toThrow("Legacy mail assignments need verified hostnames");
        expect(
          (await db.query("SELECT engine, organization_id FROM managed_mail_service")).rows,
        ).toEqual([{ engine: "engine-id", organization_id: "owner" }]);
        await db.exec(`
        ALTER TABLE managed_mail_service ADD COLUMN hostname text;
        UPDATE managed_mail_service SET hostname = 'mail.example.test' WHERE engine = 'engine-id';
      `);
      }
      await upgrade();
      if (!populated) {
        expect((await db.query("SELECT engine FROM managed_mail_host")).rows).toEqual([]);
        await db.exec(`
        INSERT INTO managed_mail_host VALUES ('engine-id', 'mail.example.test', false);
        INSERT INTO managed_mail_service (id, organization_id, engine, placement, hostname)
        VALUES ('service', 'owner', 'engine-id', 'standard', 'mail.example.test');
      `);
      }
      await db.exec("DELETE FROM organization WHERE id = 'owner'");
      expect(
        (await db.query("SELECT engine, hostname, shared FROM managed_mail_host")).rows,
      ).toEqual([{ engine: "engine-id", hostname: "mail.example.test", shared: false }]);
      expect(
        (await db.query("SELECT id, organization_id, engine, hostname FROM managed_mail_service"))
          .rows,
      ).toEqual([
        {
          id: "service",
          organization_id: null,
          engine: "engine-id",
          hostname: "mail.example.test",
        },
      ]);
    } finally {
      await db.close();
    }
  },
);
