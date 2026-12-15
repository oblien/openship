import { guardMailboxSmtpRemoval } from "@repo/platform/engine/modules/managed-mail/mailbox-smtp";
import { sendingOwner } from "@repo/platform/engine/modules/managed-mail/sending-owner";
import { mailRoutePath, mailAccountStatus, mailRequestDomains, readMailRequestBody } from "../mail/account-path";
import type { Context } from "hono";
import {
  engineRequest,
  hostedMailboxScope,
  type MailTarget,
} from "@repo/platform/engine/modules/managed-mail/engine-client";
import { managedInboxMx } from "@repo/contracts/managed-mail";
import { configureMailDomainDns, type MailDnsReview } from "../mail/admin/domain-dns-provider.service";
import { checkAaaa, checkMx } from "../mail/admin/dns-scan.service";
import { verifySenderOwnership } from "@repo/platform/engine/modules/managed-mail/sending";
import { permission } from "../../lib/permission";
import { verifyMailDomainOwnership } from "../mail/domain-proof";
import { mailEntitlementLimits } from "@repo/platform/engine/modules/managed-mail/billing";
import { AppError } from "@repo/core";
import {
  managedMailboxCapacity,
  type MailDomainDnsSchema,
} from "@repo/contracts";
import { createProvisionLock } from "@repo/platform/engine/lib/provision-lock";
import { requireMailEntitlement } from "@repo/platform/engine/modules/managed-mail/service";
import { validateMailDomain } from "@repo/platform/engine/modules/mail/mail-domain";
import { getRequestContext } from "../../lib/request-context";

import type { Static } from "@sinclair/typebox";
type DomainDns = Static<typeof MailDomainDnsSchema>;

function notFound(): never {
  throw new AppError("Mail resource not found.", 404, "MAIL_NOT_FOUND");
}
function limit(message: string): never {
  throw new AppError(message, 409, "MAIL_PLAN_LIMIT");
}

export async function managedAccount(
  c: Context, pattern: string, engine: MailTarget, dnsReview?: MailDnsReview,
) {
  const ctx = getRequestContext(c);
  const method = c.req.method;
  const serverId = c.req.param("serverId")!;

  const path = mailRoutePath(pattern, { ...c.req.param(), serverId: engine.serverId });
  const root = "/admin/" + encodeURIComponent(engine.serverId);
  const inboxMx = (domain: string) => managedInboxMx(domain, engine.publicHostname ?? engine.hostname);
  // Hosted outbound mail is authenticated by the workspace's sending provider.
  // Existing workers also store records for sending directly from the mailbox host.
  const publicDns = ({ domain, acknowledgedAt, createdAt }: DomainDns): DomainDns => ({
    domain, records: { mx: inboxMx(domain) }, acknowledgedAt, createdAt,
  });
  const { primary, ownsPrimary, reservedAddresses } = hostedMailboxScope(engine);
  const query = new URLSearchParams();
  for (const key of ["domain", "hard", "cascade"]) {
    const value = c.req.query(key);
    if (value !== undefined) query.set(key, value);
  }
  const suffix = query.size ? "?" + query : "";
  const body =
    ["POST", "PATCH"].includes(method) && c.req.header("content-type")?.includes("application/json")
      ? await readMailRequestBody(c)
      : undefined;
  const requestedDomains = mailRequestDomains(c, body);
  if ((!ownsPrimary && requestedDomains.includes(primary)) || new Set(requestedDomains).size > 1) notFound();
  const domain = requestedDomains[0] ?? "";
  async function readDomainDns() {
    const row = await engineRequest<DomainDns>(engine, root + "/domains/" + encodeURIComponent(domain) + "/dns");
    if (row.domain !== domain) notFound();
    return publicDns(row);
  }

  const reservedAddress = (address: string) => reservedAddresses.includes(address);
  if (ownsPrimary && domain === primary) {
    // The installation's domain and operator mailboxes are permanent infrastructure.
    const email = c.req.param("email")?.toLowerCase() ?? String(body?.localPart ?? "").trim().toLowerCase() + "@" + primary;
    if (reservedAddress(email)) notFound();
    if (method !== "GET" && (pattern.endsWith("/domains/:domain") || path === root + "/domains"))
      throw new AppError("The installation domain must stay active on this server.", 409);
  }

  async function domains() {
    const { domains } = await engineRequest<{ domains: Array<{ domain: string; defaultQuotaMB?: number }> }>(
      engine,
      root + "/domains",
    );
    return ownsPrimary ? domains : domains.filter((item) => item.domain !== primary);
  }
  if (method === "GET" && path === root + "/domains") return c.json({ domains: await domains() });

  if (method === "GET") {
    if (path === root + "/stats") {
      const statsQuery = new URLSearchParams();
      if (ownsPrimary) {
        for (const address of reservedAddresses) statsQuery.append("excludeMailbox", address);
      } else {
        statsQuery.set("excludeDomain", primary);
      }
      if (c.req.query("inbox") === "1") statsQuery.set("inbox", "1");
      return c.json(await engineRequest<object>(engine, statsQuery.size ? path + "?" + statsQuery : path));
    }
    if (ownsPrimary && domain === primary && path === root + "/mailboxes") {
      const { mailboxes } = await engineRequest<{ mailboxes: Array<{ username: string }> }>(engine, path + suffix);
      return c.json({ mailboxes: mailboxes.filter(box => !reservedAddress(box.username)) });
    }
    if (pattern.endsWith("/domains/:domain/dns"))
      return c.json(await readDomainDns());
    if (path === root + "/domains-dns/pending") {
      const { pending } = await engineRequest<{ pending: DomainDns[] }>(engine, path);
      return c.json({ pending: pending.filter((row) => row.domain !== primary).map(publicDns) });
    }
    if (!domain && ["/dns-scan", "/mailboxes", "/aliases"].some((s) => path === root + s))
      throw new AppError("Select a customer domain first.", 400);
    if (path === root + "/dns-scan") {
      if (!(await domains()).some(item => item.domain === domain)) notFound();
      const checks = await Promise.all([
        checkMx(domain, inboxMx(domain), "hosted"),
        ownsPrimary && domain === primary && engine.customerIpv6
          ? checkAaaa(domain, { value: engine.customerIpv6 }, "hosted")
          : null,
      ]);
      return c.json({ domain, scannedAt: Date.now(), checks: checks.filter(Boolean) });
    }
  }

  const execute = async () => {
    if ((method === "DELETE" || (method === "PATCH" && body?.active === false)) &&
        (pattern.endsWith("/mailboxes/:email") || pattern.endsWith("/domains/:domain"))) {
      // Authorize this inbox domain on the worker before inspecting its credentials.
      if (!(await domains()).some(item => item.domain === domain)) notFound();
      await guardMailboxSmtpRemoval(ctx.organizationId, serverId, domain, c.req.param("email")?.trim().toLowerCase());
    }
    if (dnsReview) {
      if (method !== "GET") await requireMailEntitlement(ctx.organizationId, serverId);
      const dnsPath = root + "/domains/" + encodeURIComponent(domain) + "/dns";
      return {
        data: await configureMailDomainDns({ ...dnsReview, serverId }, domain, {
          read: readDomainDns,
          acknowledge: () => engineRequest(engine, dnsPath + "/acknowledge", "POST"),
        }),
      };
    }
    if (!engine.tenant && pattern.endsWith("/aliases/:id")) {
      const { aliases } = await engineRequest<{ aliases: Array<{ id: number; address: string }> }>(
        engine,
        root + "/aliases?domain=" + encodeURIComponent(primary),
      );
      if (aliases.some((alias) => alias.id === Number(c.req.param("id")) && (!ownsPrimary || reservedAddress(alias.address)))) notFound();
    }
    if (method !== "GET" && method !== "DELETE") {
      const grant = await requireMailEntitlement(ctx.organizationId, serverId);
      const plan = mailEntitlementLimits(grant);
      const limits = managedMailboxCapacity(plan, grant.dedicated, engine);
      const creatingDomain = method === "POST" && path === root + "/domains";
      if (creatingDomain || (method === "PATCH" && pattern.endsWith("/domains/:domain"))) {
        const quota = body?.defaultQuotaMB;
        if (quota !== undefined && (
          typeof quota !== "number" || !Number.isSafeInteger(quota) || quota < 0 || quota > limits.storageMB
        )) {
          limit("The default mailbox quota must fit within your plan’s storage allowance.");
        }
      }
      if (creatingDomain) {
        validateMailDomain(domain);
        const currentDomains = await domains();
        const owned = currentDomains.find(item => item.domain === domain);
        if (!owned && currentDomains.length >= plan.domains)
          throw new AppError("Your plan’s domain allowance is full.", 409, "MAIL_INBOX_DOMAIN_LIMIT");
        const { senderId, ...settings } = body ?? {};
        const input = { ...settings, domain, createPostmaster: false };
        if (senderId !== undefined) {
          if (typeof senderId !== "string") throw new AppError("Invalid sender domain.", 400);
          await permission.assert(ctx, { resourceType: "billing", resourceId: "*", action: "admin" });
          await verifySenderOwnership(await sendingOwner(ctx.organizationId, serverId), senderId, domain);
          if (owned) return { domain: owned };
          if (engine.tenant) return engine.createVerifiedDomain(input);
        } else {
          await verifyMailDomainOwnership(serverId, domain);
        }
        return engineRequest(engine, path, method, input);
      }
      if (
        path === root + "/mailboxes" ||
        (pattern.endsWith("/mailboxes/:email") && body?.quotaMB !== undefined)
      ) {
        const all = await domains();
        const mailboxDomain = all.find((item) => item.domain === domain);
        if (!mailboxDomain) notFound();
        const boxes = (
          await Promise.all(
            all.map((item) =>
              engineRequest<{ mailboxes: Array<{ username: string; quotaMB: number }> }>(
                engine,
                root + "/mailboxes?domain=" + encodeURIComponent(item.domain),
              ),
            ),
          )
        ).flatMap((item) => item.mailboxes).filter(box => !reservedAddress(box.username));
        if (method === "POST" && limits.mailboxes !== null && boxes.length >= limits.mailboxes)
          throw new AppError("Your plan’s mailbox allowance is full.", 409, "MAIL_MAILBOX_LIMIT");
        const others = boxes.filter((box) => box.username !== c.req.param("email")?.toLowerCase());
        const available =
          limits.storageMB -
          others.reduce((sum, box) => sum + (box.quotaMB || limits.storageMB), 0);
        const defaultQuota =
          limits.mailboxes === null ? 1024 : Math.floor(limits.storageMB / limits.mailboxes);
        const automaticQuota = (method === "POST" && mailboxDomain.defaultQuotaMB) || defaultQuota;
        const quota = Number(body?.quotaMB) || Math.min(available, automaticQuota);
        if (!Number.isSafeInteger(quota) || quota <= 0 || quota > available)
          limit("The mailbox quota exceeds your plan’s remaining storage.");
        return engineRequest(engine, path, method, { ...body, quotaMB: quota });
      }
      if (domain && !(await domains()).some((item) => item.domain === domain)) notFound();
    }
    return engineRequest(engine, path + suffix, method, body);
  };
  const data =
    method === "GET"
      ? await execute()
      : await createProvisionLock("managed-mail:account:" + serverId).run(execute);
  return c.json(data as object, mailAccountStatus(method, pattern));
}
