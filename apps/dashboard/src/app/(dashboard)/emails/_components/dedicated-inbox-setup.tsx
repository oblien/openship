"use client";

import { useState, type ReactNode } from "react";
import { dedicatedInboxRecords } from "@repo/contracts/managed-mail";
import { DnsRecordCard } from "@/components/shared/DnsRecordsView";
import { managedMailApi } from "@/lib/api/managed-mail";
import { HostedDomainSetup } from "./admin/add-domain-button";

export function DedicatedInboxSetup({
  serviceId,
  dns,
  draft,
  senderId,
  allowSending = false,
  hostStatus,
  onBack,
  onVerified,
}: {
  serviceId: string;
  dns?: { ipv6: string; domain?: string };
  draft?: string;
  senderId?: string;
  allowSending?: boolean;
  hostStatus?: ReactNode;
  onBack?: () => void;
  onVerified: (domain: string) => void;
}) {
  // Restore a saved identity on entry. The form owns subsequent changes while the service polls.
  const [initialSenderId] = useState(senderId);
  if (dns?.domain) {
    const { mx } = dedicatedInboxRecords(serviceId, dns.domain, dns.ipv6);
    return (
      <section className="space-y-3 rounded-2xl bg-card p-5">
        <h2 className="font-medium">Setting up mail for {dns.domain}</h2>
        <p role="status" className="text-sm text-muted-foreground">
          Once your first mailbox is ready, publish this MX record to receive messages on your dedicated server.
        </p>
        <DnsRecordCard rec={mx} />
      </section>
    );
  }

  return <HostedDomainSetup
    serverId={serviceId}
    senderId={initialSenderId}
    onCancel={onBack}
    onCreated={onVerified}
    installation={{
      draft, ipv6: dns?.ipv6, allowSending, hostStatus,
      async saveDraft(domain, id) {
        if (allowSending) await managedMailApi.configureInboxDomain(serviceId, domain, true, id);
      },
      async verify(domain, id) {
        if (!dns) return;
        if (id) await managedMailApi.configureInboxDomain(serviceId, domain, undefined, id);
        else await managedMailApi.configureInboxDomain(serviceId, domain);
      },
    }}
  />;
}
