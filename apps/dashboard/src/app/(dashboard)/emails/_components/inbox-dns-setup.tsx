import { useCallback, type ReactNode } from "react";
import type { InboxDnsRequest } from "@repo/contracts/managed-mail";
import { mailAdminApi } from "@/lib/api";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { managedMailApi } from "@/lib/api/managed-mail";

export function mailboxDnsProvider(serverId: string, domain: string) {
  return {
    reloadKey: [serverId, domain].join(":"),
    plan: (credentialId: string) => mailAdminApi.domains.dnsPlan(serverId, domain, credentialId).then(r => r.data),
    apply: (planId: string) => mailAdminApi.domains.dnsApply(serverId, domain, planId).then(r => r.data),
  };
}

export function inboxDnsProvider(serviceId: string, input: InboxDnsRequest) {
  return {
    reloadKey: [serviceId, input.domain, input.stage, input.senderId].join(":"),
    plan: (credentialId: string) => managedMailApi.inboxDnsPlan(serviceId, input, credentialId).then(r => r.data),
    apply: (planId: string) => managedMailApi.inboxDnsApply(serviceId, input, planId).then(r => r.data),
  };
}

export function InboxDnsSetup({
  serviceId,
  domain,
  stage,
  senderId,
  children,
  refreshKey,
  onApplyingChange,
}: InboxDnsRequest & { serviceId: string; refreshKey?: number; children?: ReactNode; onApplyingChange?: (applying: boolean) => void }) {
  const input = { domain, stage, ...(senderId && { senderId }) };
  const reportApplying = useCallback((_: string, applying: boolean) => onApplyingChange?.(applying), [onApplyingChange]);
  return (
    <DnsSetup layout="methods" compact hostname={domain} {...inboxDnsProvider(serviceId, input)}
      refreshKey={refreshKey} onApplyingChange={reportApplying}>
      {children}
    </DnsSetup>
  );
}
