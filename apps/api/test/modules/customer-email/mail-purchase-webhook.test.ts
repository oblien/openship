import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { closeDb } from "@repo/db";
import type { SendMailOptions } from "@repo/platform/engine/lib/mail";
import { db, repos, schema, seedOwner } from "../jobs/_harness";
import { handleOblienWebhook } from "@repo/platform/engine/modules/billing/oblien-webhook.service";
import { sendingNamespace } from "@repo/platform/engine/modules/managed-mail/billing";
import { dedicatedOrderTerms } from "@repo/platform/engine/modules/managed-mail/dedicated";
import { CustomerEmailService } from "@repo/platform/engine/modules/customer-email/service";

const provider = vi.hoisted(() => ({
  secret: "mail-checkout-test-secret",
  provision: vi.fn(),
  subscription: vi.fn(),
}));
vi.mock("@repo/platform/engine/config/env", async (original) => {
  const actual = await original<typeof import("@repo/platform/engine/config/env")>();
  return {
    ...actual,
    env: { ...actual.env, CLOUD_MODE: true, OBLIEN_WEBHOOK_SECRET: provider.secret },
  };
});
vi.mock("@repo/platform/engine/modules/managed-mail/dedicated", async (original) => ({
  ...(await original<typeof import("@repo/platform/engine/modules/managed-mail/dedicated")>()),
  provisionDedicatedOrder: provider.provision,
}));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienBillingApi: () => ({ getSubscription: provider.subscription }),
}));

async function deliver(
  namespace: string,
  event: string,
  data: Record<string, unknown>,
  id = randomUUID(),
) {
  const body = JSON.stringify({ id, event, data: { namespace, ...data } });
  return handleOblienWebhook(
    body,
    createHmac("sha256", provider.secret).update(body).digest("hex"),
    id,
  );
}

type Product = "mailboxes" | "sending" | "dedicated";
async function fixture(product: Product, grant = false) {
  const owner = await seedOwner();
  const account = sendingNamespace(owner.orgId);
  await repos.managedMail.ensureAccount(owner.orgId, account);
  const id = randomUUID();
  const serviceId = product === "dedicated" ? `managed-mail-${id}` : undefined;
  const namespace = serviceId ? `openship-mail-vm-${id}` : account;
  if (serviceId) {
    await repos.managedMail.createOrder({
      id: serviceId,
      organizationId: owner.orgId,
      placement: "dedicated",
      provisioning: true,
      billingNamespace: namespace,
      orderState: "funded",
      order: { ...dedicatedOrderTerms("business", 100), ...(grant ? { reservedGrant: true } : {}) },
    });
  }
  const metadata = {
    openship_organization: owner.orgId,
    openship_namespace: namespace,
    openship_product: serviceId ? "dedicated_mail" : "mail",
    ...(serviceId ? { openship_mail_service: serviceId } : { openship_mail_product: product }),
  };
  const paid = {
    kind: "subscription",
    paymentId: "in_first",
    amount: { unitAmount: 100, currency: "usd" },
    metadata,
  };
  return { ...owner, namespace, serviceId, paid };
}
const rows = () => db.select().from(schema.cloudCustomerEmail);
beforeEach(async () => {
  vi.resetAllMocks();
  await db.delete(schema.cloudCustomerEmail);
});
afterAll(() => closeDb());

it.each(["mailboxes", "sending", "dedicated"] as const)(
  "delivers one support welcome and a billing invoice for a paid %s plan, even after redelivery",
  async (product) => {
    const f = await fixture(product);
    const id = randomUUID();
    for (const eventId of [id, id, randomUUID()]) {
      expect((await deliver(f.namespace, "payment.succeeded", f.paid, eventId)).status).toBe(200);
    }
    const renewal = { ...f.paid, paymentId: "in_next" };
    for (const payment of [f.paid, renewal, renewal])
      expect((await deliver(f.namespace, "subscription.renewed", payment)).status).toBe(200);
    const outbox = await rows();
    expect(outbox.map((x) => x.kind).sort()).toEqual(["invoice", "invoice", "purchase"]);
    const productName = {
      dedicated: "OpenShip Dedicated Mail",
      sending: "OpenShip Mail Sending API",
      mailboxes: "OpenShip Mail",
    }[product];
    for (const row of outbox) {
      expect(row).toMatchObject({
        userId: f.userId,
        organizationId: f.orgId,
        payment: { scope: "mail", namespace: f.namespace, productName },
      });
      expect(row.payment?.serviceId).toBe(f.serviceId);
    }
    const send = vi.fn<(mail: SendMailOptions) => Promise<boolean>>().mockResolvedValue(true);
    const worker = new CustomerEmailService({
      enabled: () => true,
      repo: repos.cloudCustomerEmail,
      send,
      dashboardUrl: "https://app.openship.io",
      now: () => new Date(Date.now() + 60000),
    });
    expect(await worker.flush()).toEqual({ sent: 3, canceled: 0, failed: 0 });
    const query = new URLSearchParams({ product: "email" });
    if (f.serviceId) query.set("serviceId", f.serviceId);
    query.set("organizationId", f.orgId);
    const link = `https://app.openship.io/resources?${query}`;
    const recipient = (await repos.user.findById(f.userId))!.email;
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: recipient,
        sender: "support",
        replyTo: "support@openship.io",
        text: expect.stringContaining(link + "\n"),
      }),
    );
    const invoices = send.mock.calls
      .map(([m]) => m)
      .filter((m) => m.subject.startsWith("Your OpenShip invoice"));
    expect(invoices).toHaveLength(2);
    for (const invoice of invoices) {
      expect(invoice).toMatchObject({
        to: recipient,
        text: expect.stringContaining(link + "&tab=payment"),
      });
      expect(invoice.sender).toBeUndefined(); // The system mail transport defaults to noreply.
    }
  },
);

it("ignores grants and unfinished payments, and rejects conflicting subscription ownership", async () => {
  const f = await fixture("sending");
  const granted = await fixture("dedicated", true);
  expect((await deliver(granted.namespace, "payment.succeeded", granted.paid)).status).toBe(200);
  expect((await deliver(f.namespace, "entitlement.changed", f.paid)).status).toBe(200);
  expect(
    (await deliver(f.namespace, "payment.succeeded", { ...f.paid, kind: "topup" })).status,
  ).toBe(200);
  expect(
    (
      await deliver(f.namespace, "payment.succeeded", {
        ...f.paid,
        metadata: granted.paid.metadata,
      })
    ).status,
  ).toBe(503);
  expect(await rows()).toEqual([]);
});

it("leaves a failed dedicated synchronization retryable and verifies cancellation with the provider", async () => {
  const f = await fixture("dedicated");
  const id = randomUUID();
  provider.provision.mockRejectedValueOnce(new Error("provider unavailable"));
  expect((await deliver(f.namespace, "payment.succeeded", f.paid, id)).status).toBe(503);
  expect(await rows()).toEqual([]);
  expect((await deliver(f.namespace, "payment.succeeded", f.paid, id)).status).toBe(200);
  provider.subscription.mockResolvedValueOnce({ subscription: null });
  expect(
    (await deliver(f.namespace, "subscription.updated", { cancelAtPeriodEnd: true })).status,
  ).toBe(200);
  expect(await rows()).toHaveLength(2);
  provider.subscription.mockResolvedValue({
    subscription: { status: "canceled", canceledAt: "2026-10-01T00:00:00Z" },
  });
  expect((await deliver(f.namespace, "subscription.canceled", {})).status).toBe(200);
  expect(provider.subscription).toHaveBeenCalledWith(f.namespace);
  expect((await rows()).find((r) => r.kind === "cancellation")).toMatchObject({
    organizationId: f.orgId,
    cancellation: { scope: "mail", serviceId: f.serviceId },
  });
});
