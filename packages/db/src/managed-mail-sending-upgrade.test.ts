import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("restores ownership from both setup drafts and completed dedicated installations only when the assignment is unique", async () => {
  const db = new PGlite("memory://");
  const migrate = (name: string) => db.exec(readFileSync(new URL("../drizzle/" + name + ".sql", import.meta.url), "utf8"));
  try {
    await db.exec("CREATE TABLE organization (id text PRIMARY KEY); INSERT INTO organization VALUES ('workspace');");
    for (const name of ["0236_managed_mail_service", "0237_shared_mail_hosts", "0238_dedicated_mail_orders", "0239_mail_plan_changes", "0241_mail_placement_services"]) await migrate(name);
    const orders = [
      { inboxDomainDraft: "draft.test", inboxSenderId: "draft" },
      { worker: { customerDns: { domain: "live.test" } }, inboxSenderId: "live" },
      { inboxDomainDraft: "collision.test", inboxSenderId: "a" },
      { inboxDomainDraft: "collision.test", inboxSenderId: "b" },
      { inboxDomainDraft: "first.test", inboxSenderId: "duplicate-id" },
      { inboxDomainDraft: "second.test", inboxSenderId: "duplicate-id" },
      { worker: { customerDns: { domain: "inbox-only.test" } } },
    ];
    for (const [index, order] of orders.entries())
      await db.query(`INSERT INTO managed_mail_service
        (id, organization_id, placement, provisioning, billing_namespace, order_state, dedicated_order)
        VALUES ($1, 'workspace', 'dedicated', true, $1, 'funded', $2::jsonb)`, ["service-" + index, JSON.stringify(order)]);
    await migrate("0242_mail_sending_services");
    expect((await db.query("SELECT domain, service_id FROM managed_mail_sender ORDER BY domain")).rows).toEqual([
      { domain: "draft.test", service_id: "service-0" }, { domain: "live.test", service_id: "service-1" },
    ]);
    expect((await db.query("SELECT id FROM managed_mail_service WHERE sending_enabled ORDER BY id")).rows)
      .toEqual([{ id: "service-0" }, { id: "service-1" }]);
  } finally {
    await db.close();
  }
}, 30000);
