import { AppError, isValidCustomHostname } from "@repo/core";
import type { SendingDomainStatus } from "@repo/contracts/managed-mail";
import { normalizeName } from "@repo/platform/engine/modules/dns/names";
import { mailTxtPolicy, type DnsRecordInput } from "@repo/platform/engine/modules/dns/types";

/** The sending service supplies the records. The browser selects only the sender ID. */
export function senderDnsRecords(sender: SendingDomainStatus): DnsRecordInput[] {
  const domain = normalizeName(sender.domain);
  if (sender.state === "disabled") throw new AppError("This sender domain is disabled.", 409);
  if (!isValidCustomHostname(domain) || domain.startsWith("*")) throw new AppError("Invalid sender domain.", 502);
  return sender.records.map(record => {
    const name = normalizeName(record.name);
    if (name !== domain && !name.endsWith("." + domain))
      throw new AppError("The sender returned a DNS record outside its domain.", 502);
    const content = record.value.trim();
    if (record.type === "TXT") {
      return { type: "TXT", name, content, ...(!mailTxtPolicy(name, content) && { append: true }) };
    }
    if (record.type === "CNAME") return { type: "CNAME", name, content, proxied: false };
    if (record.type === "MX" && name !== domain) {
      const match = /^(?:(\d{1,5})\s+)?([^\s]+)$/.exec(content);
      const target = match && normalizeName(match[2]);
      const priority = Number(match?.[1] ?? 10);
      if (target && isValidCustomHostname(target) && !target.startsWith("*") && priority <= 65535)
        return { type: "MX", name, content: target, priority };
    }
    throw new AppError("Review this sender DNS record manually.", 409);
  });
}
