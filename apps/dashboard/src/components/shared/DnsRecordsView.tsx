"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { useI18n, interpolate } from "@/components/i18n-provider";
import type { DnsRecord, DnsRecords } from "@/lib/api";

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Convert an FQDN into the form DNS-provider UIs accept:
 *   - Root domain (`oblien.com` when domain=oblien.com) → `@`
 *   - Subdomain (`dkim._domainkey.oblien.com`)           → `dkim._domainkey`
 *   - Anything else                                      → as-is
 */
export function displayDnsName(fullName: string, domain: string): string {
  if (fullName === domain) return "@";
  if (fullName.endsWith(`.${domain}`)) {
    return fullName.slice(0, fullName.length - domain.length - 1);
  }
  return fullName;
}

/**
 * Iteration order: host records first, mail-delivery records next, then any
 * `extraRecords` (e.g. the SES send-hop DKIM CNAMEs + MAIL FROM added by the
 * outbound relay) last.
 */
export function recordsToList(records: DnsRecords): DnsRecord[] {
  return [
    records.a,
    records.aaaa,
    records.mx,
    records.spf,
    records.dkim,
    records.dmarc,
    ...(records.extraRecords ?? []),
  ].filter((r): r is DnsRecord => r !== undefined);
}

// ─── Components ──────────────────────────────────────────────────────────────

export type DisplayDnsRecord = DnsRecord & { badge?: ReactNode; note?: ReactNode };

interface DnsRecordsViewProps {
  records: DnsRecords | DisplayDnsRecord[];
  domain?: string;
  /** Grid columns at lg+. Default 2; pass 1 for a tighter sidebar layout. */
  columns?: 1 | 2;
}

/**
 * Self-contained grid of record cards. Drop into any container; takes
 * care of iteration and per-card UI.
 */
export function DnsRecordsView({
  records,
  domain,
  columns = 2,
}: DnsRecordsViewProps) {
  const { t } = useI18n();
  const rows: DisplayDnsRecord[] = Array.isArray(records) ? records : recordsToList(records);
  const colsClass = columns === 1 ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-2";
  return (
    <ul aria-label={t.emailsAdmin.dns.heading} className={`grid ${colsClass} gap-3`}>
      {rows.map(rec => (
        <li key={recordKey(rec)} className="grid min-w-0">
          <DnsRecordCard rec={rec} domain={domain} />
        </li>
      ))}
    </ul>
  );
}

export function DnsRecordCard({
  rec,
  domain,
}: {
  rec: DisplayDnsRecord;
  /** DNS zone for relative names. Omit when the authoritative zone is unknown. */
  domain?: string;
}) {
  const { t } = useI18n();
  const w = t.widgets.shared.dnsRecords;
  return (
    <div className="bg-card rounded-xl border border-border/60 p-4">
      <div className="flex items-center gap-2 mb-3">
        <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
          {rec.type}
        </span>
        {rec.type === "MX" && rec.priority !== undefined && (
          <span className="text-xs text-muted-foreground/70">
            {interpolate(w.priority, { n: String(rec.priority) })}
          </span>
        )}
        {rec.required === false && (
          <span className="text-xs text-muted-foreground/70 ms-auto">
            {w.recommended}
          </span>
        )}
        {rec.badge && <span className="ms-auto">{rec.badge}</span>}
      </div>

      <DnsRecordFields rec={rec} domain={domain} />
      {rec.note && <p className="mt-3 text-xs text-muted-foreground">{rec.note}</p>}
    </div>
  );
}

export function DnsRecordFields({ rec, domain, stacked = false }: { rec: DnsRecord; domain?: string; stacked?: boolean }) {
  const { t } = useI18n();
  const w = t.widgets.shared.dnsRecords;
  const displayedName = domain ? displayDnsName(rec.name, domain) : rec.name;

  return (
    <div className={stacked ? "divide-y divide-border/60 rounded-xl border border-border/60 bg-background/40" : "space-y-2 font-mono text-[12px]"}>
      <DnsRecordField
        stacked={stacked}
        fieldLabel={w.name}
        value={displayedName}
      />
      <DnsRecordField
        stacked={stacked}
        fieldLabel={w.value}
        value={rec.value}
      />
    </div>
  );
}

function DnsRecordField({
  fieldLabel,
  value,
  stacked,
}: {
  fieldLabel: string;
  value: string;
  stacked: boolean;
}) {
  return (
    <div className={stacked ? "rounded-lg transition-colors has-[[data-copied=true]]:bg-success-bg grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3" : "group/dns-field flex items-start gap-2"}>
      <span className={stacked ? "text-xs text-muted-foreground" : "text-xs text-muted-foreground/70 font-sans w-10 shrink-0 mt-0.5"}>
        {fieldLabel}
      </span>
      <div dir="ltr" className={stacked ? "col-start-1 break-all text-start font-mono text-[13px] leading-relaxed text-foreground" : "flex-1 min-w-0 bg-muted/40 transition-colors group-has-[[data-copied=true]]/dns-field:bg-success-bg rounded-md px-2 py-1.5 text-foreground/90 break-all"}>
        {value}
      </div>
      <RecordCopy value={value} label={fieldLabel} className="col-start-2 row-start-1 row-span-2" />
    </div>
  );
}

function RecordCopy({ value, label, showLabel = false, className }: {
  value: string;
  label: string;
  showLabel?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const [copiedValue, setCopiedValue] = useState<string>();
  const copied = copiedValue === value;
  const action = showLabel ? label : t.widgets.shared.dnsRecords.copy + " · " + label;
  async function copy() {
    try {
      await copyText(value);
      setCopiedValue(value);
    } catch (error) {
      observeCaughtError(error, "dashboard/components/shared/DnsRecordsView");
    }
  }
  return <Button type="button" variant="ghost" size="sm" onClick={copy} data-copied={copied} data-copy-all={showLabel && copied || undefined} title={action} aria-label={action}
    className={cn("h-auto min-h-7 gap-2 px-1.5 py-1 text-muted-foreground [&_svg]:size-3.5", copied && showLabel && "bg-success-bg text-success hover:bg-success-bg", className)}>
    <UiIcon name={copied ? "check" : "copy"} className={copied ? "text-success" : undefined} />
    <span role="status" className={showLabel ? undefined : "sr-only"}>
      {copied ? t.settings.common.copied : showLabel ? label : ""}
    </span>
  </Button>;
}

export function recordKey(record: DnsRecord) {
  return JSON.stringify([record.type, record.name, record.value, record.priority]);
}

export function CopyDnsRecords({ records }: { records: DnsRecord[] }) {
  const { t } = useI18n();
  const labels = t.deploy.dns.record;
  const dns = t.widgets.shared.dnsRecords;
  const withPriority = records.some(record => record.priority !== undefined);
  const clipboardRows = [
    [labels.fieldType, labels.fieldName, labels.fieldValue, ...(withPriority ? [dns.priorityLabel] : [])],
    ...records.map(record => [record.type, record.name, record.value, ...(withPriority ? [String(record.priority ?? "")] : [])]),
  ];
  const clipboard = clipboardRows.map(cells => cells.map(cell =>
    /["\t\n\r]/.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell
  ).join("\t")).join("\n");

  return <RecordCopy value={clipboard} label={dns.copyAll} showLabel />;
}
