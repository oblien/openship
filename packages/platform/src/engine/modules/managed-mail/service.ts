import { createHash, randomUUID } from "node:crypto";
import { bindReadyMailEngine, engineResponse, sharedMailTarget } from "./engine-client";
import { dedicatedSendingEntitlement, independentSendingService } from "./sending-owner";
import { customerWebmailStatus } from "./customer-webmail";
import { enrolledMailEngine } from "./dedicated-fleet";
import { confirmDedicatedPurchase, dedicatedCoverage, orderLock } from "./dedicated";
import { customerOwnsWebmail } from "./dedicated-contract";
import { z } from "zod";
import { MAIL_PLACEMENTS } from "@repo/core/managed-mail";
import { AppError, PRICING } from "@repo/core";
import { diagnostics } from "@repo/core/diagnostics";
import { repos } from "@repo/db";
import {
  managedMailboxCapacity,
  type ManagedMailSummary,
  type MailPlacement,
} from "@repo/contracts";
import { env } from "../../config/env";
import { createProvisionLock, tryWithProvisionLock } from "../../lib/provision-lock";
import { workspaceForServer } from "../../lib/cloud-workspace-scope";
import {
  assertHostedMailEnrollment,
  dedicatedMailEnrollmentEnabled,
  paidEmailPlan,
  mailCheckoutSummary,
  mailEntitlements,
  mailEntitlementLimits,
  type MailEntitlement,
  reservedMailGrant,
  sharedMailActivationEnabled,
  mailEntitlement,
  sendingNamespace,
} from "./billing";

const hostname = z.hostname();
const engineSchema = z
  .object({
    origin: z.url(),
    serverId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    token: z.string().min(1),
    hostname: hostname.toLowerCase().regex(/^mail\./),
    publicHostname: hostname.toLowerCase().optional(),
    webmailUrl: z.url(),
    shared: z.boolean().optional(),
    cloudServerId: z.string().min(1).optional(),
    providerVmId: z.string().min(1).optional(),
    prepare: z.boolean().default(false),
    placement: z.enum(MAIL_PLACEMENTS),
    // Usable mailbox space on this VM, after reserving space for the OS and logs.
    mailboxStorageMB: z.number().int().positive().optional(),
  })
  .strict();
type ConfiguredEngine = z.infer<typeof engineSchema>;
export type MailEngine = Omit<ConfiguredEngine, "webmailUrl"> & {
  webmailUrl: string | null;
  /** Returns the lease used for this request. Pass it back only if that request lost SSH. */
  ensureInstallerAccess?: (signal: AbortSignal, failedLease?: string) => Promise<string>;
  customerProjectId?: string;
  customerDomain?: string;
  customerIpv6?: string;
  dedicatedServiceId?: string;
};
function configError() {
  return new AppError(
    "Managed mail capacity is misconfigured. Contact the operator.",
    503,
    "MAIL_CAPACITY_CONFIG",
  );
}
function secureOrigin(value: string) {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === "/" &&
    (url.protocol === "https:" ||
      (env.NODE_ENV !== "production" &&
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
}
// The engine identity is stable across process restarts and display-name changes.
export function engineIdentity(engine: MailEngine) {
  return createHash("sha256")
    .update(new URL(engine.origin).origin + "/" + engine.serverId)
    .digest("hex");
}
export function mailEngines() {
  let rows: ConfiguredEngine[];
  try {
    rows = z.array(engineSchema).parse(JSON.parse(env.OPENSHIP_MAIL_ENGINES ?? "[]"));
  } catch {
    throw configError();
  }
  const vmIds = rows.flatMap((row) => [row.cloudServerId, row.providerVmId].filter(Boolean));
  if (
    rows.some(
      (row) =>
        (row.shared && row.placement !== "standard") ||
        (row.publicHostname && (!row.shared || rows.some(other => other !== row &&
          (other.hostname === row.publicHostname || other.publicHostname === row.publicHostname)))) ||
        ((row.cloudServerId || row.providerVmId) && row.placement !== "dedicated") ||
        (row.providerVmId && row.cloudServerId) ||
        !secureOrigin(row.origin) ||
        !secureOrigin(row.webmailUrl),
    ) ||
    new Set(rows.map(engineIdentity)).size !== rows.length ||
    new Set(vmIds).size !== vmIds.length ||
    new Set(rows.map((row) => new URL(row.webmailUrl).origin)).size !== rows.length ||
    new Set(rows.map((row) => row.hostname.toLowerCase())).size !== rows.length
  )
    throw configError();
  return rows;
}

function availableMailEngines(org: string) {
  return mailEngines().filter(engine =>
    !engine.cloudServerId && !engine.providerVmId &&
    (engine.placement === "dedicated"
      ? dedicatedMailEnrollmentEnabled(org)
      : env.OPENSHIP_MAIL_HOSTED_ENROLLMENT_ENABLED || (engine.shared && sharedMailActivationEnabled(org)))
  );
}

export async function requireMailEntitlement(org: string, serviceId?: string): Promise<MailEntitlement> {
  const row = serviceId ? await repos.managedMail.service(org, serviceId) : null;
  if (serviceId && (!row || row.orderState === "closed")) throw new AppError("Mail service not found.", 404);
  let entitlement;
  if (row?.order) entitlement = await dedicatedCoverage(row);
  else if (row?.placement === "dedicated") {
    entitlement = reservedMailGrant(org);
    if (!entitlement && !independentSendingService(row)) entitlement = await mailEntitlement(org, "mailboxes");
  } else entitlement = await mailEntitlement(org, "mailboxes");
  if (!entitlement)
    throw new AppError(
      "A hosted mailbox plan or paid compute plan is required.",
      402,
      "MAIL_PLAN_REQUIRED",
    );
  return entitlement;
}

type Binding = NonNullable<Awaited<ReturnType<typeof repos.managedMail.forOrganization>>>;
async function boundEngine(org: string, row: Binding) {
  if (row.cloudServerId && !row.order) await requireMailVm(org, row.cloudServerId);
  const enrolled = row.order?.worker ? enrolledMailEngine(row) : undefined;
  const target = (enrolled ? [enrolled] : mailEngines()).find(
    (engine) =>
      engineIdentity(engine) === row.engine &&
      engine.hostname === row.hostname &&
      ((row.order ? engine.providerVmId : engine.cloudServerId) ?? null) === row.cloudServerId &&
      (!engine.providerVmId || !!row.order) &&
      engine.placement === row.placement &&
      !!engine.shared === row.shared,
  );
  if (!target)
    throw new AppError(
      "Your mail engine is temporarily unavailable.",
      503,
      "MAIL_ENGINE_UNAVAILABLE",
    );
  return row.order
    ? {
        ...target,
        customerProjectId: row.order.webmailProjectId,
        mailboxStorageMB: Math.min(row.order.storageGB * 1024, target.mailboxStorageMB ?? Infinity),
      }
    : target;
}
async function webmailLoginOrigin(engine: MailEngine): Promise<string | null> {
  if (!engine.webmailUrl) return null;
  const configured = new URL(engine.webmailUrl).origin;
  if (engine.placement !== "dedicated") return configured;
  try {
    const response = await engineResponse(engine,
      "/admin/" + encodeURIComponent(engine.serverId) + "/webmail/login-route", "GET", undefined, 3_000);
    const route = await response.json() as { url: string | null; verifiedUrl: string | null };
    // Only the operator-pinned origin may be used without a verified project route.
    if (!route.verifiedUrl) return route.url === configured ? configured : null;
    if (typeof route.verifiedUrl !== "string" || !URL.canParse(route.verifiedUrl)) return null;
    const url = new URL(route.verifiedUrl);
    return url.protocol === "https:" && url.origin === route.verifiedUrl &&
      hostname.safeParse(url.hostname).success ? url.origin : null;
  } catch (error) {
    // Workers from before route discovery only support their operator-pinned URL.
    if (error instanceof AppError && error.statusCode === 404) return configured;
    throw error;
  }
}

/** DNS selects a possible assignment. Only the assigned worker can confirm hosting. */
export async function hostedMailboxOrigin(selector: { id: string } | { hostname: string }, domain: string) {
  const shared = "hostname" in selector
    ? mailEngines().find(engine => engine.shared && engine.publicHostname === selector.hostname)
    : undefined;
  const row = await repos.managedMail.discoverMailboxService(shared ? { hostname: shared.hostname } : selector);
  if (!row?.organizationId) return null;
  const engine = await boundEngine(row.organizationId, row);
  const path = "/admin/" + encodeURIComponent(engine.serverId) + "/domains/" + encodeURIComponent(domain);
  try {
    const response = await engineResponse(engine, path, "GET", undefined, 6_000);
    const result = z.object({ domain: z.object({ domain: z.string(), active: z.boolean() }) }).safeParse(await response.json());
    if (!result.success) throw new AppError("The mail worker returned an invalid domain.", 502);
    if (result.data.domain.domain === domain && result.data.domain.active)
      return customerOwnsWebmail(row.order)
        ? await customerWebmailStatus(row).then(app => (app?.installed && app.verifiedUrl) || null)
        : await webmailLoginOrigin(engine);
    return null;
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) return null;
    throw error;
  }
}
async function summary(
  org: string,
  row: Binding,
): Promise<NonNullable<ManagedMailSummary["service"]>> {
  const customerApp = row.order?.webmailProjectId ? await customerWebmailStatus(row) : null;
  const project = customerApp?.projectId ? { webmailProjectId: customerApp.projectId } : {};
  if (row.provisioning) {
    const deployment = customerApp?.projectId && await repos.deployment.findLatestByProject(customerApp.projectId);
    const readyHostname = row.engine && row.order?.readyMailHost === row.hostname ? row.hostname : null;
    const address = customerApp ? customerApp.address : row.order?.webmailAddress;
    return {
      id: row.id,
      ...project,
      ...(row.orderState === "funded" && row.order && (!row.order.reservedGrant || row.cloudServerId) &&
        { mailboxStorageMB: row.order.storageGB * 1024 }),
      ...(row.orderState === "funded" && row.order?.webmailOwner === "customer" && {
          webmailSetup: {
            ...(readyHostname && { readyHostname, ...((!customerApp?.installed || !address || row.order.webmailDraft &&
              deployment && deployment.id === row.order.webmailPreviousDeploymentId) && { needsInstall: true as const }) }),
            runtime: {
              webmail: customerApp?.installed ? "running" : !deployment ? "pending" :
                ["failed", "cancelled", "rejected", "partial_failure"].includes(deployment.status) ? "failed" : "starting",
              engine: readyHostname ? "ready" : row.order.workerAccessDenied && !row.order.worker ? "access_denied" :
                row.engine || row.order.worker?.technicalDomain ? "installing" :
                row.order.worker?.customerDns ? "awaiting_domain" : "connecting",
            },
            address, hostname: address && !row.order.webmailDraft && customerApp?.hostname || undefined, inboxDomainDraft: row.order.inboxDomainDraft, inboxSenderId: row.order.inboxSenderId,
            ...(row.order.reservedGrant && !row.cloudServerId && !reservedMailGrant(org)?.fundedVm && { needsHostAssignment: true as const }),
          },
        }),
      placement: row.placement,
      ...(row.cloudServerId ? { cloudServerId: row.cloudServerId } : {}),
      ...(row.order?.worker?.customerDns && { customerDns: row.order.worker.customerDns }),
      provisioning:
        row.orderState === "checkout"
          ? "payment"
          : !row.cloudServerId
            ? "vm"
            : row.engine
              ? "install"
              : "network",
    };
  }
  const target = await boundEngine(org, row);
  return {
    id: row.id,
    ...project,
    placement: row.placement,
    ...(row.cloudServerId ? { cloudServerId: row.cloudServerId } : {}),
    ...(row.placement === "dedicated" && target.mailboxStorageMB !== undefined
      ? { mailboxStorageMB: target.mailboxStorageMB }
      : {}),
    hostname: target.publicHostname ?? target.hostname,
    ...(row.order?.worker?.customerDns && { customerDns: row.order.worker.customerDns }),
    // The already-provisioned fleet address also works when the worker's control API is offline.
    webmailUrl: customerOwnsWebmail(row.order)
      ? (customerApp?.installed && customerApp.verifiedUrl) || null
      : await webmailLoginOrigin(target).catch(() => {
          diagnostics.warn("managed-mail", "Could not read the worker's Webmail route. Using its configured origin.", { serviceId: row.id });
          return target.webmailUrl ? new URL(target.webmailUrl).origin : null;
        }),
  };
}

export async function mailServiceSummary(
  org: string,
  serviceId?: string,
  canRead?: (id: string) => Promise<boolean>,
  scope: "service" | "plans" = "service",
): Promise<ManagedMailSummary> {
  const [primary, reserved, orders] = await Promise.all([
    repos.managedMail.forOrganization(org, "standard"),
    repos.managedMail.forOrganization(org, "dedicated"),
    repos.managedMail.orders(org),
  ]);
  const all = [...(primary ? [primary] : []), ...(reserved ? [reserved] : []), ...orders];
  const readable = canRead ? await Promise.all(all.map((item) => canRead(item.id))) : undefined;
  const bindings = all.filter((_, index) => !readable || readable[index]);
  const defaultId = primary?.id ?? (reserved?.cloudServerId ? reserved.id : undefined);
  const row = scope === "plans" ? undefined : bindings.find((item) => item.id === (serviceId ?? defaultId));
  if (serviceId && !row) throw new AppError("Mail service not found.", 404);
  let checkoutUnavailable = false;
  if (serviceId && row?.orderState === "checkout" && row.order?.webmailOwner === "customer") {
    try {
      // Both the plan inventory and the allowance calculation reference this order snapshot.
      Object.assign(row, await confirmDedicatedPurchase(org, serviceId));
    } catch (cause) {
      if (cause instanceof AppError && cause.statusCode < 500) throw cause;
      checkoutUnavailable = true;
      diagnostics.warn("managed-mail", "Could not confirm the dedicated checkout.", { serviceId });
    }
  }
  const services = bindings.map((item) => ({
    id: item.id,
    placement: item.placement,
    hostname: item.shared ? undefined : item.hostname ?? undefined,
    plan: item.order?.plan,
    storageGB: item.order?.reservedGrant && !item.cloudServerId ? undefined : item.order?.storageGB,
    pendingCheckout: item.orderState === "checkout",
    provisioning: item.provisioning && !(item.hostname && item.order?.readyMailHost === item.hostname),
    ...(item.orderState === "funded" && item.provisioning && !item.engine &&
      item.order?.webmailOwner === "customer" && (!item.order.webmailAddress || item.order.worker?.customerDns) &&
      { needsSetup: true }),
  }));
  const grantHost = reserved ?? orders.find(item => item.order?.reservedGrant);
  const service = row ? await summary(org, row) : null;
  const account = await repos.managedMail.account(org);
  let paid: ReturnType<typeof paidEmailPlan> | undefined;
  const readSubscription = () => (paid ??= paidEmailPlan(org));
  let billed: Awaited<ReturnType<typeof paidEmailPlan>> = null;
  let grant: MailEntitlement | null, mailboxGrant: MailEntitlement | null;
  let reservation: ReturnType<typeof reservedMailGrant>;
  let recipients = 0;
  let defaultProduct: ManagedMailSummary["defaultProduct"];
  const accountPlans: NonNullable<ManagedMailSummary["accountPlans"]> = {};
  try {
    reservation = reservedMailGrant(org);
    const entitlement = mailEntitlements(org, readSubscription);
    grant = await entitlement("sending");
    defaultProduct = grant ? (grant.sendingOnly ? "sending" : "mailboxes") : undefined;
    mailboxGrant = grant?.sendingOnly ? await entitlement("mailboxes") : grant;
    if (grant?.sendingOnly) accountPlans.sending = grant.plan;
    // Older customer-VM installations use the workspace mailbox entitlement.
    const accountHost = primary ?? (reserved?.cloudServerId && !reservation ? reserved : null);
    if (mailboxGrant && (!accountHost || bindings.some(item => item.id === accountHost.id))) {
      accountPlans.mailboxes = mailboxGrant.plan;
      accountPlans.mailboxServiceId = accountHost?.id;
    }
    if (row?.placement !== "dedicated" && (paid || account?.checkout?.id)) billed = await readSubscription();
    if (row && independentSendingService(row)) grant = mailboxGrant = await dedicatedSendingEntitlement(row);
    recipients = grant ? mailEntitlementLimits(grant).recipients : 0;
  } catch (error) {
    if (!service && services.length === 0) throw error;
    return {
      service,
      services,
      plan: null,
      product: row?.placement === "dedicated" ? "dedicated" : undefined,
      billingUnavailable: true,
      hostedEnrollmentEnabled: env.OPENSHIP_MAIL_HOSTED_ENROLLMENT_ENABLED,
      dedicatedEnrollmentEnabled: dedicatedMailEnrollmentEnabled(org),
    };
  }
  const slots = availableMailEngines(org).filter(engine =>
    engine.placement === "dedicated" ? !!reservation && !reserved : !primary && !service,
  );
  const occupancy = await Promise.all(
    slots.map((engine) =>
      repos.managedMail.occupied(engineIdentity(engine), engine.hostname, engine.shared),
    ),
  );
  const checkout = row?.placement === "dedicated"
    ? {}
    : await mailCheckoutSummary(account, !!billed);
  const plan = grant && mailEntitlementLimits(grant);
  const mailboxPlan = mailboxGrant && mailEntitlementLimits(mailboxGrant);
  return {
    service,
    services,
    ...(checkoutUnavailable && { billingUnavailable: true }),
    plan: grant?.plan ?? null,
    subscriptionTarget: row?.order
      ? row.orderState === "funded" && !row.order.reservedGrant
        ? row.id
        : undefined
      : billed && row?.placement !== "dedicated"
        ? "account"
        : undefined,
    subscriptionPlan: billed
      ? { plan: billed.plan, product: billed.sendingOnly ? "sending" : "mailboxes", renewalGrace: billed.renewalGrace }
      : undefined,
    defaultProduct,
    accountPlans,
    mailboxPlan: mailboxGrant?.plan ?? null,
    limits: plan
      ? {
          domains: mailboxPlan?.domains ?? plan.domains,
          recipients,
          recipientsPerMinute: plan.recipientsPerMinute,
          ...(mailboxPlan
            ? managedMailboxCapacity(mailboxPlan, mailboxGrant?.dedicated, service)
            : { storageMB: 0, mailboxes: 0 }),
        }
      : undefined,
    ...checkout,
    product: row?.placement === "dedicated"
      ? "dedicated"
      : grant
        ? "sendingOnly" in grant && grant.sendingOnly
          ? "sending"
          : "mailboxes"
        : undefined,
    checkoutEnabled: env.BILLING_ENABLED,
    hostedEnrollmentEnabled: env.OPENSHIP_MAIL_HOSTED_ENROLLMENT_ENABLED,
    dedicatedEnrollmentEnabled: dedicatedMailEnrollmentEnabled(org),
    sendingConfigured: row && independentSendingService(row) ? row.sendingEnabled : !!account?.sendingEnabled,
    sendingAllowance: recipients,
    sendingDomainLimit: plan?.domains,
    dedicated: !!mailboxGrant?.dedicated,
    hostingAvailable:
      !!service ||
      slots.some((engine, index) => engine.placement === "standard" && !occupancy[index]),
    reservedGrant: reservation && (!grantHost || bindings.some(item => item.id === grantHost.id))
      ? {
          plan: reservation.plan,
          serviceId: grantHost?.id,
          limits: grantHost ? undefined : {
            ...managedMailboxCapacity(PRICING.mail.plans[reservation.plan], true, reservation.fundedVm
              ? { placement: "dedicated", mailboxStorageMB: reservation.fundedVm.storageGB * 1024 } : null),
            domains: PRICING.mail.plans[reservation.plan].domains,
            recipients: PRICING.mail.plans[reservation.plan].recipients,
            recipientsPerMinute: PRICING.mail.plans[reservation.plan].recipientsPerMinute,
          },
        }
      : undefined,
    reservedHostingAvailable: !reservation?.fundedVm && slots.some(
      (engine, index) =>
        engine.placement === "dedicated" && !engine.cloudServerId && !occupancy[index],
    ),
  };
}
export async function requireMailVm(org: string, serverId: string) {
  const { workspace } = await workspaceForServer(org, serverId);
  if (!workspace || workspace.remote || workspace.deletionInProgress)
    throw new AppError("Select an active Cloud VM in this organization.", 409);
}

export async function activateMailService(
  org: string,
  placement: MailPlacement,
  cloudServerId?: string,
) {
  const lock = placement === "dedicated" ? orderLock(org) : createProvisionLock(`managed-mail:activate:${org}`);
  return lock.run(async () => {
    const existing = await repos.managedMail.forOrganization(org, placement);
    if (cloudServerId && placement !== "dedicated")
      throw new AppError("A VM is only used for dedicated mail.", 400);
    if (existing) {
      if (existing.placement !== placement || existing.cloudServerId !== (cloudServerId ?? null))
        throw new AppError(
          "Mail is already active on another target. Moving existing inboxes requires a migration.",
          409,
        );
      return summary(org, existing);
    }
    if (placement === "dedicated" && (reservedMailGrant(org)?.fundedVm ||
        (await repos.managedMail.orders(org)).some(item => item.order?.reservedGrant)))
      throw new AppError("Open the dedicated mail service to continue setup.", 409);
    if (placement === "dedicated") assertHostedMailEnrollment(org);
    else if (!sharedMailActivationEnabled(org)) assertHostedMailEnrollment();
    if (cloudServerId)
      throw new AppError("Choose a new dedicated mail server in Email plans.", 409);
    if (placement === "dedicated" && !reservedMailGrant(org))
      throw new AppError(
        "Dedicated mail requires a reserved VM entitlement.",
        402,
        "MAIL_DEDICATED_REQUIRED",
      );
    if (placement === "standard") await requireMailEntitlement(org);
    for (const engine of availableMailEngines(org).filter(item => item.placement === placement)) {
      const slot = engineIdentity(engine);
      const lock = "managed-mail:slot:" + slot;
      const reserve = async () => {
        if (await repos.managedMail.occupied(slot, engine.hostname, engine.shared)) return null;
        if (!(await bindReadyMailEngine(engine, sendingNamespace(org)))) return null;
        return repos.managedMail.claim({
          organizationId: org,
          id: "managed-mail-" + randomUUID(),
          placement,
          shared: !!engine.shared,
          engine: slot,
          hostname: engine.hostname,
        });
      };
      const row = engine.shared
        ? await createProvisionLock(lock).run(reserve)
        : await tryWithProvisionLock(lock, reserve);
      if (row) return summary(org, row);
    }
    throw new AppError(
      "No mail engine is available for this placement yet.",
      503,
      "MAIL_CAPACITY_FULL",
    );
  });
}
export async function customerEngine(org: string, serviceId: string) {
  const row = await repos.managedMail.service(org, serviceId);
  if (!row || row.orderState === "closed")
    throw new AppError("Mail service not found", 404, "MAIL_NOT_FOUND");
  if (row.provisioning && !(row.engine && row.hostname && row.order?.readyMailHost === row.hostname))
    throw new AppError("Your mail VM is being prepared.", 409, "MAIL_PROVISIONING");
  const engine = await boundEngine(org, row);
  return row.shared ? sharedMailTarget(engine, sendingNamespace(org), row.id) : { ...engine, tenant: undefined };
}
