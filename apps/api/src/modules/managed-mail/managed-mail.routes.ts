import { buyRecipientPack, recipientPackStatus } from "@repo/platform/engine/modules/managed-mail/recipient-packs";
import {
  previewMailChange,
  confirmMailChange,
  mailChangeStatus,
  cancelMailChange,
} from "@repo/platform/engine/modules/managed-mail/plan-change";
import { configureInboxDomain, inboxDnsRecords } from "./inbox-domain";
import { requireMailboxSmtpAdmin, listMailboxPasswords, createMailboxPassword, revokeMailboxPassword } from "./mailbox-smtp.controller";
import { openCustomerWebmail } from "@repo/platform/engine/modules/managed-mail/customer-webmail";
import { returnPathDnsRecords, senderDnsRecords } from "./sender-dns";
import { mailDnsRequest } from "../mail/dns-request";
import { reviewMailRecords } from "../mail/admin/domain-dns-provider.service";
import type { DnsRecordInput } from "@repo/platform/engine/modules/dns/types";
import type { SenderDeliverability, SendingDomainStatus } from "@repo/contracts/managed-mail";
import { discoverMailbox } from "./discovery";
import { connectHostedSending } from "@repo/platform/engine/modules/managed-mail/hosted-sending";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  MailChangePreviewInput,
  MailChangeConfirmInput,
  MailChangeCancelInput,
  MailCheckoutInput,
  MailRecipientPackInput,
  MailPlacementInput,
  WebmailAddressInput,
  DedicatedInboxDomainInput,
  SendingDomainInput,
  InboxDnsInput,
  DnsPlanSelectionSchema,
  DnsReviewInputSchema,
  MailRequestSchemas,
  ManagedTestEmailInput,
  MAIL_ATTACHMENT_LIMITS,
  MailSendInput,
  MailRelayKeyInput,
  MailboxSmtpPasswordInput,
  sendingCapInput,
} from "@repo/contracts";
import type { Static } from "@sinclair/typebox";
import { AppError, PRICING } from "@repo/core";
import { repos } from "@repo/db";
import { sendingOwner, type SendingOwner } from "@repo/platform/engine/modules/managed-mail/sending-owner";
import { receiveMarketingPause } from "@repo/platform/engine/modules/managed-mail/marketing-webhook";
import { sendingUsage, sendingReceipt, sendingQueue } from "@repo/platform/engine/modules/managed-mail/sending-quota";
import { env } from "@repo/platform/engine/config/env";
import {
  cancelEmailCheckout,
  emailCheckout,
  emailPortal,
} from "@repo/platform/engine/modules/managed-mail/billing";
import {
  activateMailService,
  mailServiceSummary,
} from "@repo/platform/engine/modules/managed-mail/service";
import {
  listMailApiKeys,
  revokeMailApiKey,
  releaseSendingDomain,
  submitMail,
  getSendingDomain,
  ownedSendingDomains,
  verifySendingDomain,
  senderDeliverability,
  enableSenderReturnPath,
  prepareSendingDomain,
  verifiedSendingKey,
  sendManagedTestEmail,
  identitySendingUsage,
  updateSendingCap,
} from "@repo/platform/engine/modules/managed-mail/sending";
import { operationContext, operationData } from "../../lib/operation-context";
import { getRequestContext } from "../../lib/request-context";
import {
  dedicated, dedicatedCheckout,
  ensureReservedMailOrder, orderLock, requireDedicatedSetupPlan,
  manageDedicatedOrder,
  saveWebmailAddress,
} from "@repo/platform/engine/modules/managed-mail/dedicated";
import { checkPermissionOnResource, permission } from "../../lib/permission";
import type { PermissionSpec } from "../../lib/route-permission";
import { secureRouter } from "../../lib/secure-router";
import { linkedMailRequest, resolveMailAccountTarget } from "../mail/account-target";
import { mailRoutePath, providerId } from "../mail/account-path";

const r = secureRouter(new Hono(), {
  module: "mail",
  basePath: "/api/mail",
  mcpExcluded: "Manage hosted mail and its credentials in the Emails dashboard.",
});

r.public("post", "/marketing-webhook/:namespace", {
  reason: "Oblien Mail signs each pause event with a namespace-specific secret.",
  rateLimit: "webhook-ingress",
}, async c => {
  await receiveMarketingPause(c.req.param("namespace") ?? "", await c.req.text(),
    c.req.header("x-webhook-signature"), c.req.header("x-webhook-id"));
  return c.json({ received: true });
});

r.public("get", "/discovery", { reason: "Find a hosted mailbox login before signing in." }, async (c) => {
  c.header("Cache-Control", "no-store");
  const webmailUrl = env.CLOUD_MODE && await discoverMailbox(c.req.query("domain"));
  return webmailUrl ? c.json({ webmailUrl }) : c.json({ error: "Hosted mailbox server not found." }, 404);
});

/** Cloud owns these operations. On a linked instance, forward only the
 * declared path and its validated body under the organization's connection. */
function cloudRoute(
  method: "get" | "post" | "put" | "delete",
  path: string,
  { authorize, ...spec }: PermissionSpec & { authorize?: (c: Context) => Promise<void> },
  handle: (org: string, c: Context) => Promise<object>,
) {
  r[method](path, spec, async (c) => {
    const ctx = getRequestContext(c);
    c.header("Cache-Control", "no-store");
    if (authorize) await authorize(c);
    if (env.CLOUD_MODE) return c.json(await handle(ctx.organizationId, c));
    const request = await linkedMailRequest(ctx, c.req.query("serviceId"));
    if (c.req.param("id") !== undefined) providerId(c);
    const result = await request(mailRoutePath(path, c.req.param()), {
      method: c.req.method,
      ...(spec.body && {
        headers: { "content-type": "application/json" },
        body: await c.req.text(),
      }),
    });
    return c.json(result);
  });
}

const mailBilling = { resourceType: "billing", resourceId: "*", action: "admin" } as const;
// Provider IDs are scoped to the authorized workspace by requestSendingOwner.
const senderAdmin = { tag: "mail_sender:admin", collection: true } as const;
const senderRead = { tag: "mail_sender:read", collection: true } as const;

async function serviceSummary(org: string, c: Context, scope: "service" | "plans" = "service") {
  const ctx = getRequestContext(c);
  const summary = await mailServiceSummary(
    org,
    c.req.param("serverId"),
    id => checkPermissionOnResource(ctx, { resourceType: "mail_server", resourceId: id, action: "read" }),
    scope,
  );
  const service = summary.service;
  if (service?.webmailProjectId && !await checkPermissionOnResource(ctx, {
    resourceType: "project", resourceId: service.webmailProjectId, action: "read",
  })) delete service.webmailProjectId;
  const canManageMailBilling = await checkPermissionOnResource(ctx, mailBilling);
  const canManageSenders = canManageMailBilling || await checkPermissionOnResource(ctx, {
    resourceType: "mail_sender", resourceId: "*", action: "admin",
  });
  if (!canManageMailBilling && summary.subscriptionPlan) delete summary.subscriptionPlan.renewalGrace;
  return { ...summary, canManageMailBilling, canManageSenders };
}
cloudRoute("get", "/managed", { tag: "mail_server:list" }, serviceSummary);
cloudRoute("get", "/managed/plans", { tag: "mail_server:list" }, (org, c) => serviceSummary(org, c, "plans"));
cloudRoute("get", "/managed/services/:serverId", { tag: "mail_server:list" }, serviceSummary);
cloudRoute("post", "/managed/services/:serverId/webmail-app", {
  tag: "mail_server:admin", ids: { mail_server: "serverId" },
}, (_org, c) => openCustomerWebmail(getRequestContext(c), c.req.param("serverId")!));
cloudRoute("post", "/managed/reservation/inbox-setup", { tag: "billing:admin" }, org => orderLock(org).run(async () => {
  const row = await ensureReservedMailOrder(org);
  dedicated(row);
  await requireDedicatedSetupPlan(row);
  return { serviceId: row.id };
}));
cloudRoute("put", "/managed/services/:serverId/webmail-address", {
  tag: "mail_server:admin", ids: { mail_server: "serverId" }, body: WebmailAddressInput,
}, async (org, c) => saveWebmailAddress(org, c.req.param("serverId")!, await c.req.json()));
cloudRoute("put", "/managed/reservation/webmail-address", {
  tag: "billing:admin", body: WebmailAddressInput,
}, async (org, c) => saveWebmailAddress(org, null, await c.req.json()));
cloudRoute("put", "/managed/services/:serverId/inbox-domain", {
  tag: "mail_server:admin", ids: { mail_server: "serverId" }, body: DedicatedInboxDomainInput, rateLimit: "billing-portal",
}, async (org, c) => {
  const { domain, draft, senderId } = await c.req.json<Static<typeof DedicatedInboxDomainInput>>();
  if (senderId) await permission.assert(getRequestContext(c), { resourceType: "billing", resourceId: "*", action: "admin" });
  return configureInboxDomain(org, c.req.param("serverId")!, domain, draft, senderId);
});
const inboxDnsPath = "/managed/services/:serverId/inbox-domain/dns";
const inboxDnsSpec = { tag: "mail_server:admin", ids: { mail_server: "serverId" }, body: InboxDnsInput } as const;
const resolveInboxRecords = async (org: string, c: Context) => {
  const input = await c.req.json<Static<typeof InboxDnsInput>>();
  if (input.senderId) {
    await permission.assert(getRequestContext(c), { resourceType: "billing", resourceId: "*", action: "admin" });
  }
  const records = await inboxDnsRecords(org, c.req.param("serverId")!, input);
  return { domain: input.domain.trim().toLowerCase(), records };
};
cloudRoute("post", inboxDnsPath + "/records", { ...inboxDnsSpec, readOnly: true }, resolveInboxRecords);
async function readInboxRecords(org: string, c: Context, input: Static<typeof InboxDnsInput>) {
  if (env.CLOUD_MODE) return resolveInboxRecords(org, c);
  const request = await linkedMailRequest(getRequestContext(c));
  // Send only the source identifiers. Review IDs and connections stay local.
  const { domain, stage, senderId } = input;
  return request<{ domain: string; records: DnsRecordInput[] }>(
    mailRoutePath(inboxDnsPath + "/records", c.req.param()), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ domain, stage, senderId }),
    });
}

async function inboxDns(c: Context, action: "plan" | "apply") {
  const request = await mailDnsRequest(c, action);
  const serverId = c.req.param("serverId")!;
  const input = await c.req.json<Static<typeof InboxDnsInput>>();
  const source = await readInboxRecords(request.organizationId, c, input);
  const { stage, senderId } = input;
  const data = await reviewMailRecords({ ...request, serverId }, ["inbox", stage, senderId ?? ""], source.domain, source.records);
  return c.json({ data });
}
r.post(inboxDnsPath + "/plan", { ...inboxDnsSpec, readOnly: true, query: DnsPlanSelectionSchema }, c => inboxDns(c, "plan"));
r.post(inboxDnsPath + "/apply", { ...inboxDnsSpec, body: MailRequestSchemas.applyInboxDns }, c => inboxDns(c, "apply"));
const changePath = "/managed/plans/:id/change";
cloudRoute("get", changePath, { tag: "billing:read" }, (org, c) =>
  mailChangeStatus(org, providerId(c)),
);
cloudRoute("get", changePath + "/:changeId", { tag: "billing:read" }, (org, c) =>
  mailChangeStatus(org, providerId(c), c.req.param("changeId")),
);
cloudRoute(
  "post",
  changePath + "/preview",
  { tag: "billing:admin", body: MailChangePreviewInput, rateLimit: "billing-portal" },
  async (org, c) =>
    previewMailChange(
      org,
      providerId(c),
      await c.req.json<Static<typeof MailChangePreviewInput>>(),
    ),
);
cloudRoute(
  "post",
  changePath,
  { tag: "billing:admin", body: MailChangeConfirmInput, rateLimit: "billing-portal" },
  async (org, c) =>
    confirmMailChange(
      org,
      providerId(c),
      (await c.req.json<Static<typeof MailChangeConfirmInput>>()).quoteId,
    ),
);
cloudRoute(
  "post",
  changePath + "/cancel",
  { tag: "billing:admin", body: MailChangeCancelInput, rateLimit: "billing-portal" },
  async (org, c) =>
    cancelMailChange(
      org,
      providerId(c),
      (await c.req.json<Static<typeof MailChangeCancelInput>>()).changeId,
    ),
);
for (const action of ["resume", "cancel", "portal"] as const) {
  cloudRoute(
    "post",
    "/managed/services/:serverId/" + action,
    { tag: "billing:admin", rateLimit: "billing-portal" },
    (org, c) => manageDedicatedOrder(org, c.req.param("serverId")!, action),
  );
}
cloudRoute(
  "post",
  "/managed/checkout",
  { tag: "billing:admin", rateLimit: "billing-portal", body: MailCheckoutInput },
  async (org, c) => {
    const { plan, product, returnMode, storageGB, purchaseId, expectedMonthlyCents } =
      await c.req.json<Static<typeof MailCheckoutInput>>();
    if (returnMode && returnMode !== "service" && product !== "sending")
      throw new AppError("Mail setup requires a Sending API plan.", 400);
    if (product === "dedicated") {
      if (!storageGB || !purchaseId || !expectedMonthlyCents)
        throw new AppError("Review the dedicated server and storage before checkout.", 400);
      return dedicatedCheckout(org, plan, storageGB, purchaseId, expectedMonthlyCents);
    }
    if (storageGB !== undefined || purchaseId !== undefined || expectedMonthlyCents !== undefined)
      throw new AppError("VM options require a dedicated mail plan.", 400);
    return emailCheckout(org, plan, product, returnMode);
  },
);
cloudRoute(
  "post",
  "/managed/checkout/cancel",
  { tag: "billing:admin", rateLimit: "billing-portal" },
  cancelEmailCheckout,
);
cloudRoute(
  "post",
  "/managed/portal",
  { tag: "billing:admin", rateLimit: "billing-portal" },
  emailPortal,
);
cloudRoute(
  "post",
  "/managed",
  { tag: "billing:admin", body: MailPlacementInput },
  async (org, c) => {
    const { placement, cloudServerId } = await c.req.json<Static<typeof MailPlacementInput>>();
    if (cloudServerId) {
      await permission.assert(getRequestContext(c), {
        resourceType: "server",
        resourceId: cloudServerId,
        action: "admin",
      });
    }
    return activateMailService(org, placement, cloudServerId);
  },
);
cloudRoute("delete", "/managed/:serverId/reservation", { tag: "billing:admin" }, async (org, c) => {
  const id = c.req.param("serverId")!;
  const request = await repos.managedMail.forOrganization(org, "dedicated");
  if (!request?.cloudServerId || request.id !== id)
    throw new AppError("Mail reservation not found.", 404);
  await permission.assert(getRequestContext(c), {
    resourceType: "server",
    resourceId: request.cloudServerId,
    action: "admin",
  });
  if (!(await repos.managedMail.cancelVmRequest(org, id)))
    throw new AppError("This request has already changed. Refresh the mail service.", 409);
  return { canceled: true };
});

async function requestSendingOwner(org: string, c: Context) {
  const serviceId = c.req.query("serviceId");
  const owner = await sendingOwner(org, serviceId);
  // A reservation can provision a new dedicated mail service on first use.
  if (owner.reservation && c.req.method !== "GET") await permission.assert(getRequestContext(c), mailBilling);
  if (serviceId !== undefined && !owner.reservation)
    await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: owner.serviceId ?? serviceId, action: "read" });
  return owner;
}

cloudRoute("get", "/sending/domains", senderAdmin, async (org, c) => {
  const owner = await requestSendingOwner(org, c);
  return owner.enabled ? ownedSendingDomains(owner) : { data: [], nextCursor: null };
});
cloudRoute("delete", "/sending/domains/:id", { tag: "billing:admin" }, async (org, c) =>
  releaseSendingDomain(await requestSendingOwner(org, c), providerId(c)),
);
cloudRoute(
  "post",
  "/sending/domains",
  { ...senderAdmin, body: SendingDomainInput },
  async (org, c) => {
    const { domain } = await c.req.json<Static<typeof SendingDomainInput>>();
    return prepareSendingDomain(await requestSendingOwner(org, c), domain.trim().toLowerCase());
  },
);
// DNS review runs on the instance that holds the DNS credential. Fetch the
// sender state from its owner in both the direct and linked mail flows.
function senderReader<T extends object>(path: string, read: (owner: SendingOwner, id: string) => Promise<T>) {
  return async (org: string, c: Context): Promise<T> => {
    const id = providerId(c);
    if (env.CLOUD_MODE) return read(await requestSendingOwner(org, c), id);
    const request = await linkedMailRequest(getRequestContext(c), c.req.query("serviceId"));
    return request<T>(mailRoutePath(path, { id }));
  };
}

const senderRoute = "/sending/domains/:id";
const deliverabilityRoute = senderRoute + "/deliverability";
const readSender = senderReader<SendingDomainStatus>(senderRoute, getSendingDomain);
const readDeliverability = senderReader<SenderDeliverability>(deliverabilityRoute, senderDeliverability);
cloudRoute("get", senderRoute, senderAdmin, readSender);
cloudRoute("get", deliverabilityRoute, senderAdmin, readDeliverability);
cloudRoute("post", senderRoute + "/return-path", { ...senderAdmin, rateLimit: "billing-portal" }, async (org, c) =>
  enableSenderReturnPath(await requestSendingOwner(org, c), providerId(c)),
);
async function senderDns(c: Context, action: "plan" | "apply", source: "sender" | "return-path") {
  const request = await mailDnsRequest(c, action);
  const id = providerId(c);
  const sender = source === "sender"
    ? { source, info: await readSender(request.organizationId, c) } as const
    : { source, info: await readDeliverability(request.organizationId, c) } as const;
  if (sender.info.id !== id) throw new AppError("Sender domain not found.", 404);
  const records = sender.source === "return-path" ? returnPathDnsRecords(sender.info) : senderDnsRecords(sender.info);
  const data = await reviewMailRecords(
    { ...request, serverId: c.req.query("serviceId") }, [source, id], sender.info.domain, records,
  );
  return c.json({ data });
}
const planSenderDns = { ...senderAdmin, readOnly: true, query: DnsPlanSelectionSchema } as const;
const applySenderDns = { ...senderAdmin, body: DnsReviewInputSchema } as const;
r.post(senderRoute + "/dns/plan", planSenderDns, c => senderDns(c, "plan", "sender"));
r.post(senderRoute + "/dns/apply", applySenderDns, c => senderDns(c, "apply", "sender"));
r.post(senderRoute + "/return-path/dns/plan", planSenderDns, c => senderDns(c, "plan", "return-path"));
r.post(senderRoute + "/return-path/dns/apply", applySenderDns, c => senderDns(c, "apply", "return-path"));
cloudRoute("post", "/sending/domains/:id/verify", senderAdmin, async (org, c) =>
  verifySendingDomain(await requestSendingOwner(org, c), providerId(c)),
);
cloudRoute("post", "/sending/domains/:id/test-email", {
  tag: "billing:admin", body: ManagedTestEmailInput, rateLimit: "mail-test-send",
}, async (org, c) => sendManagedTestEmail(
  await requestSendingOwner(org, c), providerId(c), await c.req.json<Static<typeof ManagedTestEmailInput>>(), getRequestContext(c).userId,
));
cloudRoute("get", "/sending/messages/:id", { tag: "billing:admin" }, async (org, c) =>
  sendingReceipt(await requestSendingOwner(org, c), providerId(c)),
);
cloudRoute(
  "post",
  "/sending/domains/:id/key",
  { ...senderAdmin, rateLimit: "billing-portal" },
  async (org, c) => verifiedSendingKey(getRequestContext(c), providerId(c), await requestSendingOwner(org, c)),
);
async function keyIssuer(c: Context) {
  const ctx = getRequestContext(c);
  return await checkPermissionOnResource(ctx, mailBilling) ? undefined : ctx.userId;
}
cloudRoute("get", "/sending/keys", senderAdmin, async (org, c) => {
  const owner = await requestSendingOwner(org, c);
  return owner.enabled ? listMailApiKeys(owner, await keyIssuer(c)) : { data: [] };
});
const mailboxPasswords = "/managed/services/:serverId/mailboxes/:email/smtp-passwords";
const mailboxPasswordAccess = { tag: "billing:admin", authorize: requireMailboxSmtpAdmin } as const;
cloudRoute("get", mailboxPasswords, mailboxPasswordAccess, listMailboxPasswords);
cloudRoute("post", mailboxPasswords, {
  ...mailboxPasswordAccess, body: MailboxSmtpPasswordInput, rateLimit: "billing-portal",
}, createMailboxPassword);
cloudRoute("delete", mailboxPasswords + "/:id", mailboxPasswordAccess, revokeMailboxPassword);
// Older linked consoles must upgrade instead of installing an unmetered provider credential.
r.post("/sending/domains/:id/smtp-key", { tag: "billing:admin", body: MailRelayKeyInput, rateLimit: "billing-portal" }, async (c) => {
  if (!env.CLOUD_MODE) throw new AppError("Configure the relay from this server’s Sending settings.", 404);
  const ctx = getRequestContext(c);
  if (ctx.sessionKind !== "bearer" || ctx.principalKind || c.req.header("cookie"))
    throw new AppError("Use the linked Cloud account to configure SMTP.", 403);
  c.header("Cache-Control", "no-store");
  throw new AppError("Update the linked server and enable the OpenShip API relay for this domain.", 409, "mail_api_relay_required");
});
cloudRoute("delete", "/sending/keys/:id", senderAdmin, async (org, c) =>
  revokeMailApiKey(await requestSendingOwner(org, c), providerId(c), await keyIssuer(c)),
);
r.use("/send", bodyLimit({
  maxSize: MAIL_ATTACHMENT_LIMITS.submission,
  onError: (c) => c.json({ error: "Mail submission is too large." }, 413),
}));
r.post("/send", { tag: "mail_sender:write", body: MailSendInput, authorizationHandledByOperation: true }, async (c) => {
  const input = await c.req.json<Static<typeof MailSendInput>>();
  return c.json(await operationData(c, submitMail(operationContext(c), input)), 202);
});
cloudRoute("get", "/sending/recipient-packs/:id", { tag: "billing:admin", rateLimit: "billing-portal" }, async (org, c) =>
  recipientPackStatus(await requestSendingOwner(org, c), providerId(c)));
cloudRoute("post", "/sending/recipient-packs", {
  tag: "billing:admin", body: MailRecipientPackInput, rateLimit: "billing-portal",
}, async (org, c) => {
  const owner = await requestSendingOwner(org, c);
  const { thousands, purchaseId } = await c.req.json<Static<typeof MailRecipientPackInput>>();
  return buyRecipientPack(owner, thousands, purchaseId, c.req.query("serviceId"));
});
cloudRoute("get", "/sending/queue", senderRead, async (org, c) => ({
  queue: await sendingQueue(await requestSendingOwner(org, c)),
}));
cloudRoute("get", "/sending/usage", senderRead, async (org, c) => {
  const owner = await requestSendingOwner(org, c);
  const usage = await sendingUsage(owner);
  const canBuy = env.BILLING_ENABLED && owner.enabled && (usage?.policy?.period ?? 0) > 0 &&
    await checkPermissionOnResource(getRequestContext(c), mailBilling);
  return { ...usage, ...(canBuy && { recipientPacks: PRICING.mail.recipientPacks }) };
});
for (const kind of ["senders", "domains"] as const) {
  cloudRoute("get", "/sending/usage/" + kind, senderRead, async (org, c) => ({
    usage: await identitySendingUsage(await requestSendingOwner(org, c), kind),
    canEdit: await checkPermissionOnResource(getRequestContext(c), mailBilling),
  }));
  const body = sendingCapInput(kind);
  cloudRoute("put", "/sending/caps/" + kind, { tag: "billing:admin", body }, async (org, c) => {
    const { identity, monthlyCap } = await c.req.json<Static<typeof body>>();
    return updateSendingCap(await requestSendingOwner(org, c), kind, identity, monthlyCap);
  });
}

// Installing the key follows the mailbox target, including a self-hosted installation.
const connectPath = "/managed/:serverId/sending/:id";
for (const method of ["get", "post", "delete"] as const) {
  r[method](connectPath + "/api-relay", { tag: "billing:admin", mcpExcluded: "Manages the private mail-server API relay." }, async c => {
    const org = getRequestContext(c).organizationId;
    const target = await resolveMailAccountTarget(c, "admin");
    if (getRequestContext(c).organizationId !== org || target.kind !== "instance") throw new AppError("Mail server not found.", 404);
    const serverId = c.req.param("serverId")!;
    const id = providerId(c);
    const { connectLinkedSending, linkedApiRelayState } = await import("./connect-sending");
    return c.json(method === "post" ? await connectLinkedSending(c, serverId, id, "api-relay")
      : await linkedApiRelayState(c, serverId, id, method === "delete"));
  });
}
r.post(connectPath + "/smtp", { tag: "billing:admin" }, async (c) => {
  const org = getRequestContext(c).organizationId;
  const target = await resolveMailAccountTarget(c, "admin");
  if (getRequestContext(c).organizationId !== org) throw new AppError("Mail service not found.", 404);
  if (target.kind !== "instance") throw new AppError("Hosted SMTP routing is managed by OpenShip.", 409);
  const { connectLinkedSending } = await import("./connect-sending");
  return c.json(await connectLinkedSending(c, c.req.param("serverId")!, providerId(c), "smtp"));
});
for (const method of ["get", "post"] as const) {
  r[method](connectPath, { tag: "billing:admin" }, async (c) => {
    const serviceId = c.req.param("serverId")!;
    const id = providerId(c);
    const ctx = getRequestContext(c);
    const target = await resolveMailAccountTarget(c, "admin");
    if (getRequestContext(c).organizationId !== ctx.organizationId)
      throw new AppError("Mail service not found.", 404);
    const planId = c.req.query("serviceId");
    if (target.kind !== "instance" && planId !== undefined && planId !== serviceId)
      throw new AppError("Mail service not found.", 404);
    if (target.kind === "linked")
      return c.json(
        await target.request(mailRoutePath(connectPath, c.req.param()), { method: method.toUpperCase() }),
      );
    if (target.kind === "instance") {
      if (method === "get") throw new AppError("Use the linked server’s sending settings.", 404);
      const { connectLinkedSending } = await import("./connect-sending");
      return c.json(await connectLinkedSending(c, serviceId, id));
    }
    const result = await connectHostedSending(ctx, serviceId, id, target.engine, method === "post" ? "connect" : "status");
    return c.json({ configured: result.configured });
  });
}
export const managedMailRoutes = r.hono;
