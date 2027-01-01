import { isValidCustomHostname, mailHostname } from "@repo/core";
import { CheckoutReturnModeSchema } from "./billing-inputs";
import type { ServiceRenewalGrace } from "./service-renewal";
import type { BillingPlanChangeQuote } from "./billing";
import { Type, type Static } from "@sinclair/typebox";

import {
  PAID_MAIL_PLANS,
  MAIL_PLACEMENTS,
  MAIL_PRODUCTS,
  type WebmailAddress,
  type MailProduct,
  type MailPlacement,
  type PaidMailPlan,
} from "@repo/core/managed-mail";
export type { PaidMailPlan, MailPlacement, MailProduct } from "@repo/core/managed-mail";

const paidPlan = Type.Union(PAID_MAIL_PLANS.map((plan) => Type.Literal(plan)));
export type MailPlan = PaidMailPlan | "included";
const count = Type.Integer({ minimum: 1 });
const cents = Type.Integer({ minimum: 0 });
const productCopy = Type.Object({ name: Type.String(), description: Type.String() });
export const MailPricingSchema = Type.Object({
  sendingCentsPerThousand: Type.Optional(count),
  recipientPacks: Type.Optional(Type.Object({ centsPerThousand: count, thousands: Type.Array(count) })),
  features: Type.Object({
    shared: Type.Array(Type.String()),
    dedicated: Type.Array(Type.String()),
    relay: Type.Array(Type.String()),
  }),
  products: Type.Object({ mailboxes: productCopy, dedicated: productCopy, sending: productCopy }),
  dedicatedStorage: Type.Array(Type.Object({ storageGB: count, vmMonthlyCents: cents }), {
    minItems: 1,
  }),
  tiers: Type.Array(
    Type.Object({
      id: paidPlan,
      popular: Type.Boolean(),
      name: Type.String(),
      description: Type.String(),
      checkoutPlan: Type.Union([paidPlan, Type.Null()]),
      monthlyCents: cents,
      sendingMonthlyCents: cents,
      domains: count,
      mailboxes: count,
      storageMB: count,
      recipients: count,
      recipientsPerMinute: Type.Optional(count),
      mailboxRecipients: Type.Optional(count),
    }),
    { minItems: 1 },
  ),
});
export const MailRecipientPackInput = Type.Object({ thousands: count, purchaseId: Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" }) }, { additionalProperties: false });
export type MailPricing = Static<typeof MailPricingSchema>;
/** Keep the Cloud plan separate from the server where a relay is installed. */
export function mailSendingPath(path: string, serviceId?: string) {
  return serviceId === undefined ? path : path + "?serviceId=" + encodeURIComponent(serviceId);
}

export const isManagedMailId = (id: string) => id.startsWith("managed-mail-");
export const MAIL_TENANT_TOKEN_PREFIX = "opsh_mail_";
export const CUSTOMER_WEBMAIL_PROJECT_HEADER = "x-openship-webmail-project";
export const MAIL_DEDICATED_VM_HEADER = "x-openship-mail-vm";
export const MAIL_SERVICE_HEADER = "x-openship-mail-service";
export const MAIL_INSTALLER_ERRORS = {
  disconnected: "MAIL_SSH_DISCONNECTED",
  cooldown: "MAIL_SSH_COOLDOWN",
  failed: "MAIL_INSTALLER_ERROR",
} as const;
export const managedMailNamespacePattern = /^openship-mail-[a-f0-9]{32}$/;
export function managedMailDomainProof(serviceId: string, domain: string) {
  return {
    name: "_openship-mail." + domain.trim().toLowerCase(),
    value: "openship-mail=" + serviceId,
  };
}
export function isValidInboxDomain(domain: string) {
  return !domain.startsWith("*.") && isValidCustomHostname(domain) && mailHostname(domain).length <= 253;
}

export function managedInboxMx(domain: string, hostname: string) {
  return { type: "MX" as const, name: domain, value: hostname, priority: 10 };
}

export function dedicatedInboxRecords(serviceId: string, domain: string, ipv6: string) {
  const name = mailHostname(domain);
  return {
    ownership: { type: "TXT" as const, ...managedMailDomainProof(serviceId, domain) },
    aaaa: { type: "AAAA" as const, name, value: ipv6 },
    mx: managedInboxMx(domain, name),
  };
}

type MailboxHost = { placement: MailPlacement; cloudServerId?: string; mailboxStorageMB?: number };

export function managedMailboxCapacity(
  { storageMB, mailboxes }: { storageMB: number; mailboxes: number },
  dedicated: boolean | undefined,
  host?: MailboxHost | null,
) {
  if (
    host?.placement === "dedicated" &&
    (dedicated || host.cloudServerId) &&
    host.mailboxStorageMB !== undefined
  )
    return { storageMB: host.mailboxStorageMB, mailboxes: null };
  return { storageMB, mailboxes };
}

export const WebmailAddressInput = Type.Union([
  Type.Object({ mode: Type.Literal("free"), domain: Type.String({ minLength: 1, maxLength: 63, pattern: "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$" }) }, { additionalProperties: false }),
  Type.Object({ mode: Type.Literal("custom"), customDomain: Type.String({ minLength: 3, maxLength: 253 }) }, { additionalProperties: false }),
]);

export interface DedicatedMailRuntime {
  webmail: "pending" | "starting" | "running" | "failed";
  engine: "connecting" | "access_denied" | "awaiting_domain" | "installing" | "ready";
}

export interface ManagedMailSummary {
  services?: Array<{
    id: string;
    placement: MailPlacement;
    hostname?: string;
    plan?: PaidMailPlan;
    storageGB?: number;
    pendingCheckout?: boolean;
    provisioning?: boolean;
    needsSetup?: boolean;
  }>;
  subscriptionTarget?: string;
  subscriptionPlan?: {
    plan: PaidMailPlan;
    product: Exclude<MailProduct, "dedicated">;
    renewalGrace?: ServiceRenewalGrace;
  };
  defaultProduct?: Exclude<MailProduct, "dedicated">;
  /** Workspace plans, independent of the service selected in this response. */
  accountPlans?: { sending?: MailPlan; mailboxes?: MailPlan; mailboxServiceId?: string };
  mailboxPlan?: MailPlan | null;
  plan: MailPlan | null;
  limits?: { storageMB: number; mailboxes: number | null; domains: number; recipients: number; recipientsPerMinute?: number };
  billingUnavailable?: boolean;
  /** Mailbox activation, plan changes and management of all senders' credentials. */
  canManageMailBilling?: boolean;
  /** Workspace sender setup and personal, domain-scoped application keys. */
  canManageSenders?: boolean;
  checkoutEnabled?: boolean;
  hostedEnrollmentEnabled?: boolean;
  dedicatedEnrollmentEnabled?: boolean;
  hasBillingAccount?: boolean;
  sendingConfigured?: boolean;
  sendingAllowance?: number;
  /** The sender entitlement can differ from the mailbox domain allowance. */
  sendingDomainLimit?: number;
  pendingPlan?: PaidMailPlan;
  pendingProduct?: MailProduct;
  product?: MailProduct;
  dedicated?: boolean;
  hostingAvailable?: boolean;
  reservedHostingAvailable?: boolean;
  reservedGrant?: { plan: PaidMailPlan; serviceId?: string; limits?: ManagedMailSummary["limits"] };
  service:
    | (MailboxHost & { id: string; webmailProjectId?: string; webmailSetup?: { needsInstall?: true; readyHostname?: string; runtime?: DedicatedMailRuntime; address?: WebmailAddress; hostname?: string; inboxDomainDraft?: string; inboxSenderId?: string; needsHostAssignment?: true }; customerDns?: { ipv6: string; domain?: string } } & (
          | { provisioning: "payment" | "vm" | "network" | "install" }
          | { provisioning?: undefined; hostname: string; webmailUrl: string | null }
        ))
    | null;
}
export const MailCheckoutInput = Type.Object(
  {
    plan: paidPlan,
    returnMode: Type.Optional(CheckoutReturnModeSchema),
    product: Type.Optional(Type.Union(MAIL_PRODUCTS.map((product) => Type.Literal(product)))),
    storageGB: Type.Optional(count),
    expectedMonthlyCents: Type.Optional(cents),
    purchaseId: Type.Optional(
      Type.String({
        pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$",
      }),
    ),
  },
  { additionalProperties: false },
);
export const MailPlacementInput = Type.Object(
  {
    placement: Type.Union(MAIL_PLACEMENTS.map((placement) => Type.Literal(placement))),
    cloudServerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);
export const SendingDomainInput = Type.Object(
  {
    domain: Type.String({ minLength: 3, maxLength: 253, pattern: "^[a-zA-Z0-9.-]+$" }),
  },
  { additionalProperties: false },
);
export const mailSenderId = Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" });
export const ManagedSetupRelayInput = Type.Object({
  senderId: mailSenderId,
  serviceId: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" })),
}, { additionalProperties: false });
export type ManagedSetupRelay = Static<typeof ManagedSetupRelayInput>;
export const DedicatedInboxDomainInput = Type.Object({
  ...SendingDomainInput.properties,
  draft: Type.Optional(Type.Literal(true)),
  senderId: Type.Optional(mailSenderId),
}, { additionalProperties: false });
export const InboxDnsInput = Type.Object({
  ...SendingDomainInput.properties,
  senderId: Type.Optional(mailSenderId),
  stage: Type.Union([Type.Literal("ownership"), Type.Literal("setup"), Type.Literal("receiving")]),
}, { additionalProperties: false });
export type InboxDnsRequest = Static<typeof InboxDnsInput>;

export type SendingDomainRequest = Static<typeof SendingDomainInput>;
export const MailboxSmtpPasswordInput = Type.Object({
  label: Type.String({ minLength: 1, maxLength: 100, pattern: "^[^\\u0000-\\u001f\\u007f]+$" }),
}, { additionalProperties: false });

export interface MailboxSmtpSettings {
  host: string;
  port: number;
  security: "STARTTLS required";
  username: string;
  from: string;
}

export interface MailboxSmtpPasswords {
  mailboxLogin?: MailboxSmtpSettings;
  settings: MailboxSmtpSettings;
  unavailable: "mail-server" | "verify-domain" | "inactive" | null;
  passwords: Array<{ id: string; label: string }>;
}

export const MailRelayKeyInput = Type.Object({
  installation: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  installedId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });
export const MAIL_SEND_PATH = "/mail/send";
const address = Type.String({ maxLength: 254, pattern: "^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$" });
export const MAIL_ATTACHMENT_LIMITS = {
  files: 10, perFile: 2 * 1024 * 1024, combined: 5 * 1024 * 1024,
  // Includes base64, message bodies and JSON overhead.
  submission: 8 * 1024 * 1024,
} as const;
// Visible ASCII excluding angle brackets and @ on either side of the single separator.
const threadId = Type.String({ maxLength: 254, pattern: "^<[!-;=?A-~]+@[!-;=?A-~]+>$" });
const mailAttachment = Type.Object({
  filename: Type.String({ minLength: 1, maxLength: 255, pattern: "^[^/\\\\\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]+$" }),
  contentType: Type.String({ maxLength: 78, pattern: "^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$" }),
  content: Type.String({ minLength: 4, maxLength: 4 * Math.ceil(MAIL_ATTACHMENT_LIMITS.perFile / 3),
    description: "Standard base64 file bytes, without a data URL prefix." }),
  disposition: Type.Optional(Type.Union([Type.Literal("attachment"), Type.Literal("inline")])),
  contentId: Type.Optional(Type.String({ maxLength: 78, pattern: "^[a-zA-Z0-9_.+@-]+$" })),
}, { additionalProperties: false });
export const MailSendInput = Type.Object({
  category: Type.Optional(Type.Union([Type.Literal("transactional"), Type.Literal("marketing")], {
    description: "Defaults to transactional. An unsubscribe URL implies marketing.",
  })),
  unsubscribeUrl: Type.Optional(Type.String({
    minLength: 1, maxLength: 868,
    description: "Personal HTTPS one-click endpoint for one subscriber and list. Use a signed, opaque token.",
  })),
  listId: Type.Optional(Type.String({
    minLength: 3, maxLength: 253, pattern: "^[a-zA-Z0-9.-]+$",
    description: "Stable list name under the exact sending domain, such as news.example.com.",
  })),
  metadata: Type.Optional(Type.Record(
    Type.String({ pattern: "^(?!constructor$|prototype$)[A-Za-z][A-Za-z0-9_-]{0,47}$" }),
    Type.String({ pattern: "^[A-Za-z0-9_.:-]{1,128}$" }),
    { minProperties: 1, maxProperties: 8, additionalProperties: false, description: "Private correlation tags. Use opaque IDs without recipient data or secrets." },
  )),
  from: address,
  fromName: Type.Optional(Type.String({
    minLength: 1, maxLength: 128, pattern: "^(?=\\s*\\S)[^\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+$",
    description: "Display name beside the From address. Sender authorization and quotas use the address.",
  })),
  to: Type.Array(address, { maxItems: 50 }),
  cc: Type.Optional(Type.Array(address, { maxItems: 50 })),
  bcc: Type.Optional(Type.Array(address, { maxItems: 50 })),
  replyTo: Type.Optional(Type.Array(address, { maxItems: 50 })),
  inReplyTo: Type.Optional(threadId),
  references: Type.Optional(Type.Array(threadId, { minItems: 1, maxItems: 32 })),
  attachments: Type.Optional(Type.Array(mailAttachment, { maxItems: MAIL_ATTACHMENT_LIMITS.files })),
  subject: Type.String({ minLength: 1, maxLength: 998, pattern: "^[^\\x00-\\x1f\\x7f]+$" }),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 250000 })),
  html: Type.Optional(Type.String({ minLength: 1, maxLength: 250000 })),
  idempotencyKey: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" }),
}, { additionalProperties: false });
export type MailSendRequest = Static<typeof MailSendInput>;
export const ManagedTestEmailInput = Type.Object({
  to: address,
  idempotencyKey: Type.String({ minLength: 16, maxLength: 64, pattern: "^[a-zA-Z0-9_-]+$" }),
}, { additionalProperties: false });
export type ManagedTestEmailRequest = Static<typeof ManagedTestEmailInput>;
export interface ManagedMailReceipt {
  id: string;
  category?: MailSendRequest["category"];
  metadata?: MailSendRequest["metadata"];
  state: "queued" | "dispatching" | "unknown" | "accepted" | "delivered" | "delayed" | "bounced" | "complained" | "suppressed" | "failed";
  reason: string | null;
}
export type SendingIdentityKind = "senders" | "domains";
export function sendingCapInput(kind: SendingIdentityKind) {
  return Type.Object(
    {
      identity:
        kind === "domains"
          ? SendingDomainInput.properties.domain
          : Type.String({
              maxLength: 254,
              pattern: "^[^@\\s\\x00-\\x1f\\x7f]+@[a-zA-Z0-9.-]+$",
            }),
      monthlyCap: Type.Union([
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        Type.Null(),
      ]),
    },
    { additionalProperties: false },
  );
}
export interface SendingIdentityUsage {
  accepted: number;
  pending: number;
  monthlyCap: number | null;
}
/** Workspace totals. Plan usage and recipient billing remain separate. */
export interface MailQueueCounters {
  pendingRecipients: number;
  oldestPendingAgeSeconds: number | null;
  unknownMessages: number;
  acceptedRecipients: number;
  recipientsPerSecond: number;
  submissionFailures: number;
  deliveryFailures: number;
  bounces: number;
  complaints: number;
  suppressed: number;
}

export interface MailQueueSnapshot {
  asOf: string;
  total: MailQueueCounters;
  transactional: MailQueueCounters;
  marketing: MailQueueCounters;
  marketingLimit: {
    enabled: boolean;
    paused: boolean;
    hold: "operator" | "hard_bounce_rate" | "complaint_rate" | null;
    effectivePerSecond: number;
    queueSeconds: number;
    maxPendingRecipients: number;
    availableRecipients: number;
  };
}

export interface SendingUsageSnapshot {
  canEdit: boolean;
  usage: {
    data: Array<SendingIdentityUsage & { identity: string }>;
    monthStart: string;
    resetAt: string;
    unattributed: { accepted: number; pending: number };
  } | null;
}
export interface SendingDomainStatus {
  id: string;
  domain: string;
  state: "pending_dns" | "verifying" | "ready" | "verification_failed" | "disabled";
  checkedAt: string;
  reason: string | null;
  records: Array<{ type: string; name: string; value: string; status: "pending" | "verified" | "lookup_error" }>;
}

/** Optional guidance is independent of the records that gate sending. */
export interface SenderDeliverability {
  id: string;
  domain: string;
  dmarc: {
    name: string;
    status: "published" | "missing" | "review" | "lookup_error";
    suggestedValue: string | null;
  };
  returnPath: {
    host: string;
    required: boolean;
    status: "pending_dns" | "available" | "verifying" | "active" | "failed" | "conflict" | "lookup_error";
    records: SendingDomainStatus["records"];
  };
}

/** The sending API encodes MX preference and exchange in one DNS value. */
export function senderMxValue(value: string) {
  const match = /^(?:(\d{1,5})\s+)?([^\s]+)$/.exec(value.trim());
  if (!match) return null;
  const priority = Number(match[1] ?? 10);
  const exchange = match[2]!.toLowerCase().replace(/\.$/, "");
  return priority <= 65535 && !exchange.startsWith("*") && isValidCustomHostname(exchange)
    ? { value: exchange, priority } : null;
}

export const MailChangePreviewInput = Type.Object(
  {
    plan: paidPlan,
    product: Type.Optional(Type.Literal("mailboxes")),
    storageGB: Type.Optional(count),
    idempotencyKey: Type.String({ minLength: 16, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" }),
  },
  { additionalProperties: false },
);
export type MailChangeSelection = Static<typeof MailChangePreviewInput>;
export const MailChangeConfirmInput = Type.Object(
  {
    quoteId: Type.String({ minLength: 1, maxLength: 255, pattern: "^[A-Za-z0-9_-]+$" }),
    confirmRestart: Type.Literal(true),
  },
  { additionalProperties: false },
);
export const MailChangeCancelInput = Type.Object(
  { changeId: Type.String({ minLength: 1, maxLength: 255, pattern: "^[A-Za-z0-9_-]+$" }) },
  { additionalProperties: false },
);

export interface MailPlanAllowance {
  domains: number;
  recipients: number;
  recipientsPerMinute?: number;
  mailboxes?: number;
  storageGB?: number;
}
export interface MailPlanChangeQuote extends BillingPlanChangeQuote {
  allowances: { current: MailPlanAllowance; next: MailPlanAllowance };
}
