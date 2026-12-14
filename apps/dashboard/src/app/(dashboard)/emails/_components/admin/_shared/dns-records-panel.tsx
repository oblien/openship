"use client";

import type { ReactNode } from "react";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { CopyDnsRecords, DnsRecordsView, recordKey, type DisplayDnsRecord } from "@/components/shared/DnsRecordsView";
import { SectionCard } from "./section-card";

export function DnsRecordsPanel({ domain, records, zone, children }: {
  domain: string;
  records?: DisplayDnsRecord[];
  /** Use relative names only when the authoritative DNS zone is known. */
  zone?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const unique = new Map<string, DisplayDnsRecord>();
  for (const record of records ?? []) {
    const key = recordKey(record);
    unique.set(key, { ...unique.get(key), ...record });
  }
  const rows = Array.from(unique.values());
  return (
    <SectionCard
      title={t.emailsAdmin.dns.recordsTitle}
      description={interpolate(t.emailsAdmin.dns.recordsDesc, { domain })}
      icon="file-text"
      density="split"
      className="transition-colors has-[[data-copy-all=true]]:bg-success-bg"
      action={rows.length ? <CopyDnsRecords records={rows} /> : undefined}
    >
      <div className="p-5">
        {rows.length ? <DnsRecordsView records={rows} domain={zone} /> : children}
      </div>
    </SectionCard>
  );
}
