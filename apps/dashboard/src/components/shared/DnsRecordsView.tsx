"use client";

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";

/**
 * Shared DNS-records grid. Renders the 4 required records (MX/SPF/DKIM/
 * DMARC) plus optional A/AAAA host records.
 *
 * Used in two places:
 *   - The DKIM hold banner (`/emails` page) while the install is paused.
 *   - The Mail tab's ProvisionedView (server detail page) as a permanent
 *     reference card - so the user can re-copy a record they botched at
 *     publication time without SSHing to the VPS to read the state file.
 *
 * Same component, same UX in both places (Type chip, short-form Name,
 * copy buttons).
 */

import { useState, type ReactNode } from "react";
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

interface DnsRecordsViewProps {
  records: DnsRecords;
  domain: string;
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
  const rows = recordsToList(records);
  const colsClass = columns === 1 ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-2";
  return (
    <div className={`grid ${colsClass} gap-3`}>
      {rows.map((rec, i) => (
        <DnsRecordCard key={i} rec={rec} domain={domain} />
      ))}
    </div>
  );
}

export function DnsRecordCard({
  rec,
  domain,
  status,
}: {
  rec: DnsRecord;
  /** DNS zone for relative names. Omit when the authoritative zone is unknown. */
  domain?: string;
  status?: ReactNode;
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
        {status && <span className="ms-auto">{status}</span>}
      </div>

      <DnsRecordFields rec={rec} domain={domain} />
    </div>
  );
}

export function DnsRecordFields({ rec, domain, stacked = false }: { rec: DnsRecord; domain?: string; stacked?: boolean }) {
  const { t } = useI18n();
  const w = t.widgets.shared.dnsRecords;
  const [copied, setCopied] = useState<"name" | "value" | null>(null);
  const displayedName = domain ? displayDnsName(rec.name, domain) : rec.name;

  const copy = async (which: "name" | "value", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
      setTimeout(() => setCopied(null), 1200);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "dashboard/components/shared/DnsRecordsView");
      // Non-HTTPS context - silently no-op.
    }
  };

  return (
    <div className={stacked ? "divide-y divide-border/60 rounded-xl border border-border/60 bg-background/40" : "space-y-2 font-mono text-[12px]"}>
      <DnsRecordField
        stacked={stacked}
        fieldLabel={w.name}
        value={displayedName}
        copied={copied === "name"}
        onCopy={() => copy("name", displayedName)}
      />
      <DnsRecordField
        stacked={stacked}
        fieldLabel={w.value}
        value={rec.value}
        copied={copied === "value"}
        onCopy={() => copy("value", rec.value)}
      />
    </div>
  );
}

function DnsRecordField({
  fieldLabel,
  value,
  copied,
  onCopy,
  stacked,
}: {
  fieldLabel: string;
  value: string;
  copied: boolean;
  onCopy: () => void;
  stacked: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className={stacked ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3" : "flex items-start gap-2"}>
      <span className={stacked ? "text-xs text-muted-foreground" : "text-xs text-muted-foreground/70 font-sans w-10 shrink-0 mt-0.5"}>
        {fieldLabel}
      </span>
      <div dir="ltr" className={stacked ? "col-start-1 break-all text-start font-mono text-[13px] leading-relaxed text-foreground" : "flex-1 min-w-0 bg-muted/40 rounded-md px-2 py-1.5 text-foreground/90 break-all"}>
        {value}
      </div>
      <button
        type="button"
        onClick={onCopy}
        aria-label={`${t.widgets.shared.dnsRecords.copy} · ${fieldLabel}`}
        className="col-start-2 row-start-1 row-span-2 rounded-md text-muted-foreground hover:bg-muted hover:text-foreground transition-colors p-1.5"
        title={t.widgets.shared.dnsRecords.copy}
      >
        {copied ? (
          <UiIcon name="check" className="size-3.5 text-success" />
        ) : (
          <UiIcon name="copy" className="size-3.5" />
        )}
      </button>
    </div>
  );
}
