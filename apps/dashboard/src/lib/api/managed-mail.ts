import type { CheckoutReturnMode } from "@repo/core";
import { mailSendingPath } from "@repo/contracts/managed-mail";
import type {
  BillingPlanChange,
  MailPlanChangeQuote,
  MailChangeSelection,
  MailboxSmtpPasswords,
  MailboxSmtpSettings,
  ManagedMailSummary,
  InboxDnsRequest,
  ManagedMailReceipt,
  ManagedTestEmailRequest,
  MailPlacement,
  MailProduct,
  MailPricing,
  PaidMailPlan,
  SendingDomainStatus,
  SenderDeliverability,
  SendingIdentityKind,
  MailQueueSnapshot,
  SendingUsageSnapshot,
} from "@repo/contracts";
import type { DnsPlanResult, DnsProvisionResult } from "./dns";
import { api } from "./client";

const senderPath = (id: string) => "mail/sending/domains/" + encodeURIComponent(id);

const changePath = (target: string) =>
  "mail/managed/plans/" + encodeURIComponent(target) + "/change";

const inboxDomainPath = (id: string) => "mail/managed/services/" + encodeURIComponent(id) + "/inbox-domain";

const mailboxPasswordsPath = (serverId: string, email: string) =>
  `mail/managed/services/${encodeURIComponent(serverId)}/mailboxes/${encodeURIComponent(email)}/smtp-passwords`;

export const mailboxSmtpApi = {
  list: (serverId: string, email: string) => api.get<MailboxSmtpPasswords>(mailboxPasswordsPath(serverId, email)),
  generate: (serverId: string, email: string, label: string) =>
    api.post<{ settings: MailboxSmtpSettings; secret: string }>(mailboxPasswordsPath(serverId, email), { label }),
  revoke: (serverId: string, email: string, id: string) =>
    api.delete(mailboxPasswordsPath(serverId, email) + "/" + encodeURIComponent(id)),
};

export function createManagedMailApi(serviceId?: string) {
  const scoped = (path: string) => mailSendingPath(path, serviceId);
  return {
    previewChange: (target: string, input: MailChangeSelection) =>
      api.post<MailPlanChangeQuote>(changePath(target) + "/preview", input),
    confirmChange: (target: string, quoteId: string) =>
      api.post<BillingPlanChange>(changePath(target), { quoteId, confirmRestart: true }),
    changeStatus: (target: string, changeId?: string) =>
      api.get<{ change: BillingPlanChange | null; pending: boolean }>(
        changePath(target) + (changeId ? "/" + encodeURIComponent(changeId) : ""),
      ),
    cancelChange: (target: string, changeId: string) =>
      api.post<BillingPlanChange>(changePath(target) + "/cancel", { changeId }),
    checkout: (
      plan: PaidMailPlan,
      product: MailProduct = "mailboxes",
      options?: { storageGB: number; purchaseId: string; expectedMonthlyCents: number } | { returnMode: CheckoutReturnMode },
    ) => api.post<{ url: string }>("mail/managed/checkout", { plan, product, ...options }),
    portal: () => api.post<{ url: string }>("mail/managed/portal"),
    cancelCheckout: () => api.post("mail/managed/checkout/cancel"),
    domains: () =>
      api.get<{ data: Array<{ domain: string; id: string; ownership: string; disabled: boolean }> }>(
        scoped("mail/sending/domains"),
      ),
    release: (id: string) => api.delete(scoped(senderPath(id))),
    summary: (serviceId?: string | null, scope: "service" | "plans" = "service") =>
      api.get<ManagedMailSummary>(serviceId ? "mail/managed/services/" + encodeURIComponent(serviceId) : scope === "plans" ? "mail/managed/plans" : "mail/managed"),
    startDedicatedInbox: () => api.post<{ serviceId: string }>("mail/managed/reservation/inbox-setup"),
    openWebmailApp: (id: string) =>
      api.post<{ projectId: string; view: "installer" | "domains"; deploymentId?: string }>(
        "mail/managed/services/" + encodeURIComponent(id) + "/webmail-app"),
    configureInboxDomain: (id: string, domain: string, draft?: true, senderId?: string) =>
      api.put<{ domain: string }>(inboxDomainPath(id), { domain, ...(draft && { draft }), ...(senderId && { senderId }) }),
    inboxDnsPlan: (id: string, input: InboxDnsRequest, credentialId: string) =>
      api.post<{ data: DnsPlanResult }>(inboxDomainPath(id) + "/dns/plan", input, { params: { credentialId } }),
    inboxDnsApply: (id: string, input: InboxDnsRequest, planId: string) =>
      api.post<{ data: DnsProvisionResult }>(inboxDomainPath(id) + "/dns/apply", { ...input, planId }),
    order: (id: string, action: "resume" | "portal") =>
      api.post<{ url: string }>("mail/managed/services/" + encodeURIComponent(id) + "/" + action),
    cancelOrder: (id: string) =>
      api.post("mail/managed/services/" + encodeURIComponent(id) + "/cancel"),
    activate: (placement: MailPlacement, cloudServerId?: string) =>
      api.post<NonNullable<ManagedMailSummary["service"]>>("mail/managed", {
        placement,
        cloudServerId,
      }),
    cancelVmRequest: (id: string) =>
      api.delete("mail/managed/" + encodeURIComponent(id) + "/reservation"),
    domain: (domain: string) => api.post<SendingDomainStatus>(scoped("mail/sending/domains"), { domain }),
    sender: (id: string) =>
      api.get<SendingDomainStatus>(scoped(senderPath(id))),
    deliverability: (id: string) =>
      api.get<SenderDeliverability>(scoped(senderPath(id) + "/deliverability")),
    enableReturnPath: (id: string) =>
      api.post<SenderDeliverability["returnPath"]>(scoped(senderPath(id) + "/return-path")),
    returnPathDnsPlan: (id: string, credentialId: string) =>
      api.post<{ data: DnsPlanResult }>(scoped(senderPath(id) + "/return-path/dns/plan"), undefined, { params: { credentialId } }),
    returnPathDnsApply: (id: string, planId: string) =>
      api.post<{ data: DnsProvisionResult }>(scoped(senderPath(id) + "/return-path/dns/apply"), { planId }),
    senderDnsPlan: (id: string, credentialId: string) =>
      api.post<{ data: DnsPlanResult }>(scoped(senderPath(id) + "/dns/plan"), undefined, { params: { credentialId } }),
    senderDnsApply: (id: string, planId: string) =>
      api.post<{ data: DnsProvisionResult }>(scoped(senderPath(id) + "/dns/apply"), { planId }),
    verify: (id: string) =>
      api.post<SendingDomainStatus>(scoped(senderPath(id) + "/verify")),
    testEmail: (id: string, input: ManagedTestEmailRequest) =>
      api.post<{ from: string; to: string; receipt: ManagedMailReceipt }>(
        scoped(senderPath(id) + "/test-email"), input),
    message: (id: string) => api.get<ManagedMailReceipt>(scoped("mail/sending/messages/" + encodeURIComponent(id))),
    webmailKey: (serverId: string, domain: string) =>
      api.get<{ sending: { apiOrigin?: string; keyId: string } | null }>(
        `mail/admin/${encodeURIComponent(serverId)}/webmail/sending/${encodeURIComponent(domain)}`),
    hostedSending: (serviceId: string, id: string) =>
      api.get<{ configured: boolean }>(`mail/managed/${encodeURIComponent(serviceId)}/sending/${encodeURIComponent(id)}`),
    connect: (serviceId: string, domainId: string) =>
      api.post(
        scoped("mail/managed/" + encodeURIComponent(serviceId) + "/sending/" + encodeURIComponent(domainId)),
      ),
    apiRelay: (serverId: string, id: string) =>
      api.get<{ keyId: string | null }>(scoped(`mail/managed/${encodeURIComponent(serverId)}/sending/${encodeURIComponent(id)}/api-relay`)),
    enableApiRelay: (serverId: string, id: string) =>
      api.post(scoped(`mail/managed/${encodeURIComponent(serverId)}/sending/${encodeURIComponent(id)}/api-relay`)),
    disableApiRelay: (serverId: string, id: string) =>
      api.delete(scoped(`mail/managed/${encodeURIComponent(serverId)}/sending/${encodeURIComponent(id)}/api-relay`)),
    connectSmtp: (serverId: string, id: string) =>
      api.post<{ configured: true }>(scoped(`mail/managed/${encodeURIComponent(serverId)}/sending/${encodeURIComponent(id)}/smtp`)),
    issueKey: (id: string) =>
      api.post<{ id: string; key: string }>(
        scoped(senderPath(id) + "/key"),
      ),
    keys: () =>
      api.get<{ data: Array<{ id: string; domainId: string | null; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; legacy?: boolean; smtp?: boolean }> }>(scoped("mail/sending/keys")),
    revoke: (id: string) => api.delete(scoped(`mail/sending/keys/${encodeURIComponent(id)}`)),
    buyRecipientPack: (thousands: number, purchaseId: string) =>
      api.post<{ url: string }>(scoped("mail/sending/recipient-packs"), { thousands, purchaseId }),
    recipientPack: (id: string) =>
      api.get<{ state: string; granted: number; month: string | null }>(scoped("mail/sending/recipient-packs/" + encodeURIComponent(id))),
    queue: () => api.get<{ queue: MailQueueSnapshot | null }>(scoped("mail/sending/queue")),
    usage: () =>
      api.get<{
        usedPeriod: number;
        reservedPeriod: number;
        used24h: number;
        reserved24h: number;
        policy: {
          period: number;
          daily: number;
          burst: number;
          recipientsPerMinute?: number;
          marketing?: { maxPerSecond: number; paused: boolean; reservedPercent: number; queueSeconds?: number };
        };
        recipientPacks?: MailPricing["recipientPacks"];
      }>(
        scoped("mail/sending/usage"),
      ),
    identityUsage: (kind: SendingIdentityKind) =>
      api.get<SendingUsageSnapshot>(scoped("mail/sending/usage/" + kind)),
    setCap: (kind: SendingIdentityKind, identity: string, monthlyCap: number | null) =>
      api.put<{ success: true }>(scoped("mail/sending/caps/" + kind), { identity, monthlyCap }),
  };
}

export const managedMailApi = createManagedMailApi();
