import { useCallback, type ReactNode } from "react";
import type { InboxDnsRequest } from "@repo/contracts/managed-mail";
import { reportCaughtError } from "@repo/core/diagnostics";
import { mailAdminApi } from "@/lib/api";
import { getActiveOrganizationId } from "@/lib/api/client";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { managedMailApi } from "@/lib/api/managed-mail";

export function mailboxDnsProvider(serverId: string, domain: string) {
  return {
    reloadKey: [serverId, domain].join(":"),
    plan: (credentialId: string) => mailAdminApi.domains.dnsPlan(serverId, domain, credentialId).then(r => r.data),
    apply: (planId: string) => mailAdminApi.domains.dnsApply(serverId, domain, planId).then(r => r.data),
  };
}

export function inboxDnsProvider(serviceId: string, input: InboxDnsRequest, options?: { acknowledge: boolean }) {
  return {
    reloadKey: [serviceId, input.domain, input.stage, input.senderId].join(":"),
    plan: (credentialId: string) => managedMailApi.inboxDnsPlan(serviceId, input, credentialId).then(r => r.data),
    apply: async (planId: string) => {
      const organization = getActiveOrganizationId();
      const { data } = await managedMailApi.inboxDnsApply(serviceId, input, planId);
      // Additional mailbox domains track the published records on the mail worker.
      if (data.provisioned && options?.acknowledge && organization === getActiveOrganizationId()) {
        await mailAdminApi.domains.acknowledgeDns(serviceId, input.domain).catch(error => {
          reportCaughtError(error, "dashboard/app/(dashboard)/emails/_components/inbox-dns-setup");
        });
      }
      return data;
    },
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
