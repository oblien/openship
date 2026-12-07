import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { getMailServerStats } from "../../../src/modules/mail/admin/stats.service";

const db = new PGlite();
vi.mock("@repo/platform/engine/modules/mail/admin/psql-runner", async (original) => ({
  ...await original<typeof import("@repo/platform/engine/modules/mail/admin/psql-runner")>(),
  queryOne: async (_server: string, sql: string) => (await db.query(sql)).rows[0],
}));
vi.mock("@repo/platform/engine/modules/mail/mail-engine", async (original) => ({
  ...await original<typeof import("@repo/platform/engine/modules/mail/mail-engine")>(),
  runMailCommand: async () => ({ output: [
    "alex@install.test\tINBOX\t2", "postmaster@customer.test\tINBOX\t4",
    "postmaster@install.test\tINBOX\t8", "openship@install.test\tINBOX\t16",
  ].join("\n") }),
}));

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE domain (domain text, active int);
    CREATE TABLE mailbox (domain text, username text, active int, created date DEFAULT CURRENT_DATE);
    CREATE TABLE used_quota (username text, bytes int, messages int);
    CREATE TABLE forwardings (domain text, is_alias int, active int);
    CREATE TABLE openship_domain_owner (namespace text, domain text);
    INSERT INTO domain VALUES ('install.test', 1), ('customer.test', 1);
    INSERT INTO mailbox (domain, username, active) VALUES
      ('install.test', 'postmaster@install.test', 1), ('install.test', 'openship@install.test', 1),
      ('install.test', 'alex@install.test', 1), ('customer.test', 'postmaster@customer.test', 1);
    INSERT INTO used_quota VALUES ('postmaster@install.test', 80, 8), ('openship@install.test', 160, 16),
      ('alex@install.test', 20, 2), ('postmaster@customer.test', 40, 4);
    INSERT INTO openship_domain_owner VALUES ('tenant-a', 'customer.test');
  `);
});
afterAll(() => db.close());

it("uses the same customer mailbox roster for inventory, inbox messages and storage", async () => {
  const stats = await getMailServerStats("dedicated", {
    excludeMailboxes: ["postmaster@install.test", "openship@install.test"], includeInbox: true,
  });
  expect(stats).toMatchObject({
    domains: { total: 2 }, mailboxes: { total: 2, active: 2 }, storageBytes: 60, messages: 6,
    inbox: { total: 6, domains: [
      { domain: "customer.test", mailboxes: [{ username: "postmaster@customer.test", messages: 4 }] },
      { domain: "install.test", mailboxes: [{ username: "alex@install.test", messages: 2 }] },
    ] },
  });
  expect(await getMailServerStats("shared", { namespace: "tenant-a", excludeDomain: "install.test" }))
    .toMatchObject({ domains: { total: 1 }, mailboxes: { total: 1 }, storageBytes: 40, messages: 4 });
  expect(await getMailServerStats("self-hosted"))
    .toMatchObject({ domains: { total: 2 }, mailboxes: { total: 4 }, storageBytes: 300, messages: 30 });
});
