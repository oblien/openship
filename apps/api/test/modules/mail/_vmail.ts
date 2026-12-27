import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { mailDatabaseTenant } from "@repo/platform/engine/modules/mail/tenant-session";
import { afterAll, beforeAll } from "vitest";

export const vmail = new PGlite();

beforeAll(async () => {
  await vmail.exec(await readFile(new URL("../../../../email/engine/samples/iredmail/iredmail.pgsql", import.meta.url), "utf8"));
});
afterAll(() => vmail.close());

/** Run the real mail SQL locally, substituting only the psql transport. */
export async function runVmailSql(sql: string) {
  const tenant = mailDatabaseTenant();
  try {
    const results = await vmail.exec(tenant
      ? `SET SESSION AUTHORIZATION "${tenant}"; ${sql}; SET SESSION AUTHORIZATION postgres`
      : sql);
    const row = results[tenant ? 1 : 0]?.rows[0];
    return row ? JSON.stringify(Object.values(row)[0]) : "";
  } catch (error) {
    // psql disconnects on failure. PGlite reuses the same session.
    await vmail.exec("ROLLBACK; SET SESSION AUTHORIZATION postgres");
    throw error;
  }
}
