"use client";

import type { ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { DataTable } from "./data-table";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { CopyDnsRecords, displayDnsName, DnsRecordsView, RecordCopy, recordKey, type DisplayDnsRecord } from "@/components/shared/DnsRecordsView";

export function DnsRecordsPanel({ domain, records, zone, children, complete }: {
  domain: string;
  complete?: boolean;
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
          {complete && <Icon name="check-circle" className="size-4 text-success" />}
          {complete ? t.autoDns.allInPlace : t.emailsAdmin.dns.recordsTitle}
          <span className="rounded-md bg-muted px-1.5 text-xs leading-5 text-muted-foreground">{rows.length}</span>
        </h3>
        <CopyDnsRecords records={rows} />
      </div>
      {complete ? <PublishedRecords rows={rows} zone={zone} /> : <DnsRecordsView records={rows} domain={zone} />}
    </section>
  );
}

function PublishedRecords({ rows, zone }: { rows: DisplayDnsRecord[]; zone?: string }) {
  const { t } = useI18n();
  const { fieldType, fieldName, fieldValue } = t.deploy.dns.record;
  const field = (label: string, value: string) => (
    <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg has-[[data-copied=true]]:bg-success-bg">
      <code dir="ltr" className="break-all text-xs">{value}</code>
      <RecordCopy label={label} value={value} className="shrink-0" />
    </div>
  );
  return (
    <DataTable rows={rows} rowKey={recordKey} columns={[
      { key: "type", header: fieldType, width: "112px", cell: row => (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-md bg-muted px-2 py-1 font-mono text-xs">{row.type}</span>
          {row.priority !== undefined && <span className="text-xs text-muted-foreground">
            {interpolate(t.widgets.shared.dnsRecords.priority, { n: String(row.priority) })}
          </span>}
        </div>
      ) },
      { key: "name", header: fieldName, width: "1fr", cell: row => <>
        {field(fieldName, zone ? displayDnsName(row.name, zone) : row.name)}
        <div className="mt-1 @min-[44rem]/table:hidden">
          <span className="text-xs text-muted-foreground">{fieldValue}</span>
          {field(fieldValue, row.value)}
        </div>
      </> },
      { key: "value", header: fieldValue, width: "1fr", hideBelow: "table-md", cell: row => field(fieldValue, row.value) },
    ]} />
  );
}
