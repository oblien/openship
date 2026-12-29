import { AppError, isValidCustomHostname } from "@repo/core";
import { senderMxValue, type SenderDeliverability, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { normalizeName } from "@repo/platform/engine/modules/dns/names";
import { mailTxtPolicy, type DnsRecordInput } from "@repo/platform/engine/modules/dns/types";

/** The sending service supplies the records. The browser selects only the sender ID. */
export function senderDnsRecords(sender: SendingDomainStatus): DnsRecordInput[] {
  if (sender.state === "disabled") throw new AppError("This sender domain is disabled.", 409);
  return sendingRecords(normalizeName(sender.domain), sender.records);
}

function sendingRecords(domain: string, records: SendingDomainStatus["records"]): DnsRecordInput[] {
  if (!isValidCustomHostname(domain) || domain.startsWith("*")) throw new AppError("Invalid sender domain.", 502);
  const bounceHosts = new Set(records.filter(r => r.type === "MX").map(r => normalizeName(r.name)));
  return records.map(record => {
    const name = normalizeName(record.name);
    if (name !== domain && !name.endsWith("." + domain))
      throw new AppError("The sender returned a DNS record outside its domain.", 502);
    const content = record.value.trim();
    if (record.type === "TXT") {
      const policy = mailTxtPolicy(name, content);
      if (policy === "spf1" && bounceHosts.has(name)) return { type: "TXT", name, content, createOnly: true };
      return { type: "TXT", name, content, ...(!policy && { append: true }) };
    }
    if (record.type === "CNAME") return { type: "CNAME", name, content, proxied: false };
    if (record.type === "MX" && name !== domain) {
      const mx = senderMxValue(content);
      if (mx) return { type: "MX", name, content: mx.value, priority: mx.priority, createOnly: true };
    }
    throw new AppError("Review this sender DNS record manually.", 409);
  });
}

/** Never mix the optional upgrade with signing or mailbox DNS changes. */
export function returnPathDnsRecords({ domain, returnPath }: SenderDeliverability): DnsRecordInput[] {
  const { host, records, required, status } = returnPath;
  if (required !== false || status !== "pending_dns")
    throw new AppError("The return path changed. Check its current status before editing DNS.", 409);
  if (!isValidCustomHostname(host) || host.startsWith("*") || !host.endsWith("." + domain) ||
      records.length !== 2 || records.some(record => record.name !== host) ||
      !records.some(record => record.type === "MX") ||
      !records.some(record => record.type === "TXT" && mailTxtPolicy(host, record.value) === "spf1"))
    throw new AppError("Unexpected return path DNS records.", 502);
  return sendingRecords(domain, records);
}
