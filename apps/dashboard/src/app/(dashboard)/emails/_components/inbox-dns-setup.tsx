import { useCallback, type ReactNode } from "react";
import type { InboxDnsRequest } from "@repo/contracts/managed-mail";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { managedMailApi } from "@/lib/api/managed-mail";

export function inboxDnsProvider(serviceId: string, input: InboxDnsRequest) {
  return {
    reloadKey: [serviceId, input.domain, input.stage, input.senderId].join(":"),
    plan: () => managedMailApi.inboxDnsPlan(serviceId, input).then(r => r.data),
    apply: () => managedMailApi.inboxDnsApply(serviceId, input).then(r => r.data),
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
    <DnsSetup layout="methods" hostname={domain} {...inboxDnsProvider(serviceId, input)}
      refreshKey={refreshKey} onApplyingChange={reportApplying}>
      {children}
    </DnsSetup>
  );
}
