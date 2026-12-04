"use client";

import { useState, type ReactNode } from "react";
import { dedicatedInboxRecords } from "@repo/contracts/managed-mail";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { DnsRecordsPanel } from "./admin/_shared/dns-records-panel";
import { useSenderDomain } from "./admin/sender-domain-form";
import { senderRecordRows } from "./admin/sender-domain-verification";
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
  onDraftSaved,
  onVerified,
}: {
  serviceId: string;
  dns?: { ipv6: string; domain?: string };
  draft?: string;
  senderId?: string;
  allowSending?: boolean;
  hostStatus?: ReactNode;
  onBack?: () => void;
  onDraftSaved: (domain: string, senderId?: string) => void;
  onVerified: (domain: string) => void;
}) {
  // Restore a saved identity on entry. The form owns subsequent changes while the service polls.
  const [initialSenderId] = useState(senderId);
  const { t } = useI18n();
  const saved = useSenderDomain(dns?.domain ? initialSenderId : undefined);
  if (dns?.domain) {
    const sender = saved.data?.domain === dns.domain ? saved.data : undefined;
    const { aaaa, mx } = dedicatedInboxRecords(serviceId, dns.domain, dns.ipv6);
    return (
      <section className="space-y-3 rounded-2xl bg-card p-5">
        <h2 className="font-medium">Setting up mail for {dns.domain}</h2>
        {saved.error && <p role="alert" className="text-sm text-danger">{saved.error} <Button size="sm" variant="ghost" onClick={saved.refresh}>{t.actions.retry}</Button></p>}
        <DnsRecordsPanel domain={dns.domain} records={[
          ...(sender ? senderRecordRows(sender, t.emails.cloudClient.verification.records) : []),
          aaaa, { ...mx, note: t.emails.cloudClient.domainWizard.cutover },
        ]} />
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
        if (allowSending) {
          await managedMailApi.configureInboxDomain(serviceId, domain, true, id);
          onDraftSaved(domain, id);
        }
      },
      async verify(domain, id) {
        if (!dns) return;
        if (id) await managedMailApi.configureInboxDomain(serviceId, domain, undefined, id);
        else await managedMailApi.configureInboxDomain(serviceId, domain);
      },
    }}
  />;
}
