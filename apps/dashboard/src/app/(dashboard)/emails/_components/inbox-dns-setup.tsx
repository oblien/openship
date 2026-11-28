import { useCallback, type ReactNode } from "react";
import type { InboxDnsRequest } from "@repo/contracts/managed-mail";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { managedMailApi } from "@/lib/api/managed-mail";

export function InboxDnsSetup({
  serviceId,
  domain,
  stage,
  children,
  onApplyingChange,
}: InboxDnsRequest & { serviceId: string; children?: ReactNode; onApplyingChange?: (applying: boolean) => void }) {
  const reportApplying = useCallback((_: string, applying: boolean) => onApplyingChange?.(applying), [onApplyingChange]);
  return (
    <DnsSetup layout={stage === "ownership" ? "methods" : "manual-first"} hostname={domain} reloadKey={serviceId + ":" + domain + ":" + stage}
      onApplyingChange={reportApplying}
      plan={() => managedMailApi.inboxDnsPlan(serviceId, { domain, stage }).then(r => r.data)}
      apply={() => managedMailApi.inboxDnsApply(serviceId, { domain, stage }).then(r => r.data)}>
      {children}
    </DnsSetup>
  );
}
