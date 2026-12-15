"use client";

import type { ReactNode } from "react";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { CopyDnsRecords, DnsRecordsView, recordKey, type DisplayDnsRecord } from "@/components/shared/DnsRecordsView";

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
  if (!rows.length) return children;
  return (
    <section className="min-w-0 space-y-2" aria-label={interpolate(t.emailsAdmin.dns.recordsDesc, { domain })}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          {t.emailsAdmin.dns.recordsTitle}
          <span className="rounded-md bg-muted px-1.5 text-xs leading-5 text-muted-foreground">{rows.length}</span>
        </h3>
        <CopyDnsRecords records={rows} />
      </div>
      <DnsRecordsView records={rows} domain={zone} />
    </section>
  );
}
