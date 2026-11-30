import { resolve6 } from "node:dns/promises";
import {
  dedicatedInboxRecords,
  managedMailDomainProof,
  isValidInboxDomain,
  type InboxDnsRequest,
} from "@repo/contracts/managed-mail";
import type { DnsRecordInput } from "@repo/platform/engine/modules/dns/types";
import { AppError, isValidCustomHostname, mailHostname } from "@repo/core";
import { repos } from "@repo/db";
import { dedicated, dedicatedCoverage, orderLock, requireDedicatedSetupPlan } from "@repo/platform/engine/modules/managed-mail/dedicated";
import { enrolledMailEngine } from "@repo/platform/engine/modules/managed-mail/dedicated-fleet";
import { customerEngine, engineIdentity, requireMailEntitlement } from "@repo/platform/engine/modules/managed-mail/service";
import { getSendingDomain } from "@repo/platform/engine/modules/managed-mail/sending";
import { senderDnsRecords } from "./sender-dns";
import { verifyMailDomainOwnership } from "../mail/domain-proof";

async function inboxSetupRow(org: string, serviceId: string, input: string) {
  const domain = input.trim().toLowerCase();
  const hostname = mailHostname(domain);
  if (!isValidInboxDomain(domain)) throw new AppError("Enter a valid mailbox domain.", 400);

  const row = await repos.managedMail.service(org, serviceId);
  dedicated(row);
  return { row, domain, hostname };
}

async function inboxSetup({ row, domain, hostname }: Awaited<ReturnType<typeof inboxSetupRow>>) {
  const worker = row.order?.worker;
  const dns = worker?.customerDns;
  if (
    !row.order ||
    !worker ||
    !dns ||
    row.orderState !== "funded" ||
    !(await dedicatedCoverage(row))
  )
    throw new AppError("This dedicated server is not ready for domain setup.", 409);
  if (row.provisioning && !dns.domain && row.order.webmailOwner === "customer" &&
      !row.order.webmailAddress && !row.order.webmailProjectId)
    throw new AppError("Choose your webmail address before setting up inboxes.", 409);
  return { row, order: row.order, worker, dns, domain, hostname };
}

/** Resolve only records authorized for the current setup step. MX is a separate cutover. */
export async function inboxDnsRecords(org: string, serviceId: string, input: InboxDnsRequest): Promise<DnsRecordInput[]> {
  const domain = input.domain.trim().toLowerCase();
  if (input.stage === "ownership") {
    if (domain.startsWith("*") || !isValidCustomHostname(domain))
      throw new AppError("Enter a valid mailbox domain.", 400);
    await requireMailEntitlement(org, serviceId);
    await customerEngine(org, serviceId);
    if (input.senderId) {
      const sender = await getSendingDomain(org, input.senderId);
      if (sender.id !== input.senderId || sender.domain !== domain)
        throw new AppError("Sender domain not found.", 404);
      return senderDnsRecords(sender);
    }
    const proof = managedMailDomainProof(serviceId, domain);
    if (proof.name.length > 253) throw new AppError("Enter a valid mailbox domain.", 400);
    return [{ type: "TXT", name: proof.name, content: proof.value, append: true }];
  }

  const setup = await inboxSetupRow(org, serviceId, domain);
  if (input.stage === "setup" && !setup.row.order.worker?.customerDns) {
    await requireDedicatedSetupPlan(setup.row);
    if (!setup.row.order.webmailAddress || setup.row.engine)
      throw new AppError("Choose your webmail address before setting up inboxes.", 409);
    const proof = managedMailDomainProof(serviceId, domain);
    return [{ type: "TXT", name: proof.name, content: proof.value, append: true }];
  }
  const { row, dns } = await inboxSetup(setup);
  if (
    input.stage === "setup"
      ? !row.provisioning || dns.domain
      : row.provisioning || dns.domain !== domain
  )
    throw new AppError("Mail setup has changed. Refresh to see the current records.", 409);
  const { ownership, aaaa, mx } = dedicatedInboxRecords(serviceId, domain, dns.ipv6);
  const records = input.stage === "setup" ? [ownership, aaaa] : [aaaa, mx];
  return records.map(({ value, ...record }) => ({
    ...record, content: value,
    ...(record.type === "TXT" && { append: true }),
    ...(record.type === "AAAA" && { proxied: false }),
  }));
}

export async function configureInboxDomain(org: string, serviceId: string, input: string, draft = false) {
  return orderLock(org).run(async () => {
    const setup = await inboxSetupRow(org, serviceId, input);
    if (draft) {
      const { row, domain } = setup;
      await requireDedicatedSetupPlan(row);
      if (!row.order.webmailAddress || row.engine || row.order.worker?.customerDns?.domain)
        throw new AppError("Mail setup has changed. Refresh to continue.", 409);
      await repos.managedMail.updateOrder(org, serviceId, { order: { ...row.order, inboxDomainDraft: domain } });
      return { domain };
    }
    const {
      row,
      order: currentOrder,
      worker,
      dns,
      domain,
      hostname,
    } = await inboxSetup(setup);
    if (dns.domain === domain) return { domain };
    if (dns.domain || row.engine || !row.provisioning)
      throw new AppError("This mail server already has an installation domain.", 409);

    await verifyMailDomainOwnership(serviceId, domain);
    const addresses = await resolve6(hostname).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENODATA" || e.code === "ENOTFOUND") return [];
      throw new AppError("DNS lookup is temporarily unavailable. Try again.", 503);
    });
    const expected = new URL("http://[" + dns.ipv6 + "]").hostname;
    if (
      !addresses.length ||
      addresses.some((ip) => new URL("http://[" + ip + "]").hostname !== expected)
    )
      throw new AppError(
        `Set the AAAA record for ${hostname} to ${dns.ipv6}, then verify again.`,
        409,
      );
    const order = { ...currentOrder, inboxDomainDraft: undefined, worker: { ...worker, customerDns: { ...dns, domain } } };
    const engine = enrolledMailEngine({ ...row, order });
    if (!engine) throw new AppError("The dedicated worker is temporarily unavailable.", 503);
    if (!(await repos.managedMail.attachVm(row.id, org, engineIdentity(engine), hostname, order)))
      throw new AppError("This mail hostname is already assigned to a server.", 409);
    return { domain };
  });
}
