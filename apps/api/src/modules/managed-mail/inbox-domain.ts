import { sendingOwner } from "@repo/platform/engine/modules/managed-mail/sending-owner";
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
import { hasDedicatedWebmailAddress } from "@repo/platform/engine/modules/managed-mail/customer-webmail";
import { enrolledMailEngine } from "@repo/platform/engine/modules/managed-mail/dedicated-fleet";
import { customerEngine, engineIdentity, requireMailEntitlement } from "@repo/platform/engine/modules/managed-mail/service";
import { getSendingDomain, verifySenderOwnership } from "@repo/platform/engine/modules/managed-mail/sending";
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
      !await hasDedicatedWebmailAddress(row))
    throw new AppError("Choose your webmail address before setting up inboxes.", 409);
  return { row, order: row.order, worker, dns, domain, hostname };
}

async function inboxSender(org: string, serviceId: string, id: string, domain: string) {
  const sender = await getSendingDomain(await sendingOwner(org, serviceId), id);
  if (sender.id !== id || sender.domain !== domain || sender.state === "disabled")
    throw new AppError("Sender domain not found.", 404);
  return sender;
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
      return senderDnsRecords(await inboxSender(org, serviceId, input.senderId, domain));
    }
    const proof = managedMailDomainProof(serviceId, domain);
    if (proof.name.length > 253) throw new AppError("Enter a valid mailbox domain.", 400);
    return [{ type: "TXT", name: proof.name, content: proof.value, append: true }];
  }

  const setup = await inboxSetupRow(org, serviceId, domain);
  const ownerRecords = async (): Promise<DnsRecordInput[]> => {
    if (input.senderId) {
      if (setup.row.order.inboxSenderId !== input.senderId || setup.row.order.inboxDomainDraft !== domain)
        throw new AppError("Refresh the saved domain setup.", 409);
      return senderDnsRecords(await inboxSender(org, serviceId, input.senderId, domain));
    }
    const proof = managedMailDomainProof(serviceId, domain);
    return [{ type: "TXT", name: proof.name, content: proof.value, append: true }];
  };
  if (input.stage === "setup" && !setup.row.order.worker?.customerDns) {
    await requireDedicatedSetupPlan(setup.row);
    if (setup.row.engine || !await hasDedicatedWebmailAddress(setup.row))
      throw new AppError("Choose your webmail address before setting up inboxes.", 409);
    return ownerRecords();
  }
  const { row, dns } = await inboxSetup(setup);
  if (
    input.stage === "setup"
      ? !row.provisioning || dns.domain
      : row.provisioning || dns.domain !== domain
  )
    throw new AppError("Mail setup has changed. Refresh to see the current records.", 409);
  const { aaaa, mx } = dedicatedInboxRecords(serviceId, domain, dns.ipv6);
  if (input.stage === "setup") return [
    ...await ownerRecords(),
    { type: "AAAA", name: aaaa.name, content: aaaa.value, proxied: false },
  ];
  const records = [aaaa, mx];
  return records.map(({ value, ...record }) => ({
    ...record, content: value,
    ...(record.type === "AAAA" && { proxied: false }),
  }));
}

export async function configureInboxDomain(org: string, serviceId: string, input: string, draft = false, senderId?: string) {
  return orderLock(org).run(async () => {
    const setup = await inboxSetupRow(org, serviceId, input);
    if (draft) {
      const { row, domain } = setup;
      await requireDedicatedSetupPlan(row);
      if (row.engine || row.order.worker?.customerDns?.domain || !await hasDedicatedWebmailAddress(row))
        throw new AppError("Mail setup has changed. Refresh to continue.", 409);
      if (senderId) await inboxSender(org, serviceId, senderId, domain);
      await repos.managedMail.updateOrder(org, serviceId, { order: { ...row.order, inboxDomainDraft: domain, inboxSenderId: senderId } });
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

    if (senderId || currentOrder.inboxSenderId) {
      if (!senderId || senderId !== currentOrder.inboxSenderId || domain !== currentOrder.inboxDomainDraft)
        throw new AppError("The saved sender changed. Refresh the domain setup.", 409);
      await verifySenderOwnership(await sendingOwner(org, serviceId), senderId, domain);
      if ((await inboxSender(org, serviceId, senderId, domain)).state !== "ready")
        throw new AppError("Publish the sending records and verify again to finish setting up this domain.", 409);
    } else await verifyMailDomainOwnership(serviceId, domain);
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
