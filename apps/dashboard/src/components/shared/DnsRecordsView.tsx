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
  /** Limit to one column inside a sidebar. */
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
  return (
    <div className="@container/records min-w-0">
      <ul aria-label={t.emailsAdmin.dns.heading} className={cn(
        "grid min-w-0 grid-cols-1 gap-3",
        columns === 2 && rows.length > 1 && "@min-[42rem]/records:grid-cols-2",
      )}>
        {rows.map(rec => (
          <li key={recordKey(rec)} className="grid min-w-0 grid-cols-1">
            <DnsRecordCard rec={rec} domain={domain} />
          </li>
        ))}
      </ul>
    </div>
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
    <div className="min-w-0 rounded-2xl bg-card px-4 py-3">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <DnsRecordType type={rec.type} priority={rec.priority} />
        {rec.required === false && (
          <span className="text-xs text-muted-foreground ms-auto">
            {w.recommended}
          </span>
        )}
        {rec.badge && <span className="ms-auto">{rec.badge}</span>}
      </div>

      <DnsRecordFields rec={rec} domain={domain} />
      {rec.note && <p className="mt-1 break-words text-xs leading-relaxed text-muted-foreground">{rec.note}</p>}
    </div>
  );
}

export function DnsRecordType({ type, priority }: { type: string; priority?: number }) {
  const { t } = useI18n();
  return (
    <>
      <span className="rounded-md bg-muted px-2 py-1 font-mono text-xs font-medium uppercase">
        {type}
      </span>
      {type === "MX" && priority !== undefined && (
        <span className="text-xs text-muted-foreground">
          {interpolate(t.widgets.shared.dnsRecords.priority, { n: String(priority) })}
        </span>
      )}
    </>
  );
}

function DnsRecordFields({ rec, domain }: { rec: DnsRecord; domain?: string }) {
  const { t } = useI18n();
  const { name, value } = t.widgets.shared.dnsRecords;
  return (
    <dl className="divide-y divide-border/50">
      <DnsRecordField label={name} value={domain ? displayDnsName(rec.name, domain) : rec.name} />
      <DnsRecordField label={value} value={rec.value} />
    </dl>
  );
}

export function DnsRecordField({ label, value, copyable = true }: { label: string; value: string; copyable?: boolean }) {
  return (
    <div className="relative -mx-2 min-w-0 space-y-1 rounded-lg py-2.5 ps-2 pe-11 transition-colors has-[[data-copied=true]]:bg-success-bg">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-all text-start font-mono text-[13px] leading-relaxed">
        <bdi dir="ltr" className="whitespace-pre-wrap">{value}</bdi>
        {copyable && <RecordCopy value={value} label={label} className="absolute end-1 top-1/2 -translate-y-1/2" />}
      </dd>
    </div>
  );
}

export function RecordCopy({ value, label, showLabel = false, className }: {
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
