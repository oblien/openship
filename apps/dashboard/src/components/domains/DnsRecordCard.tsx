"use client";

import type { DomainDnsRecord } from "@/lib/api/domains";

import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { useI18n, interpolate } from "@/components/i18n-provider";

/**
 * One DNS record, laid out as the form the user is about to fill in at their
 * provider: Type / Name / Value / TTL, each labelled and separately copyable.
 *
 * The previous rendering was three unlabelled lines (type, host, value), which
 * told the user nothing about WHICH provider field each string belongs in — the
 * relative host and the FQDN in particular read as redundant duplicates rather
 * than "paste this, or that one if your provider insists on the full name".
 * Every record also gets a plain-language purpose line naming its hostname, so
 * two identical-looking A rows (apex + www) are distinguishable at a glance.
 */
export default function DnsRecordCard({
  record,
  onCopy,
  purpose: customPurpose,
}: {
  record: Pick<DomainDnsRecord, "host" | "value"> & { type: DomainDnsRecord["type"] | "ALIAS"; name?: string };
  purpose?: string;
  /** Host-level copy (toast). Clipboard is written here when omitted. */
  onCopy?: (text: string) => void | Promise<void>;
}) {
  const { t } = useI18n();
  const d = t.deploy.dns;
  const r = d.record;
  const [copied, setCopied] = useState<{ field: string; text: string } | null>(null);
  const [copyError, setCopyError] = useState(false);
  const [copying, setCopying] = useState(false);
  const activeCopy = useRef<symbol | null>(null);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      activeCopy.current = null;
      clearTimeout(resetTimer.current);
    },
    [],
  );

  const copy = async (text: string, field: string) => {
    // Keep the focused copy button in the keyboard tab order while waiting.
    // aria-disabled communicates the busy state; this guard blocks activation.
    if (!text || activeCopy.current) return;
    const attempt = Symbol();
    activeCopy.current = attempt;
    clearTimeout(resetTimer.current);
    setCopied(null);
    setCopyError(false);
    setCopying(true);
    try {
      if (onCopy) await onCopy(text);
      else await copyText(text);
      if (activeCopy.current !== attempt) return;
      setCopied({ field, text });
      resetTimer.current = setTimeout(() => setCopied(null), 1600);
    } catch {
      // diagnostics-ignore: Clipboard denial is communicated by the inline status.
      if (activeCopy.current === attempt) setCopyError(true);
    } finally {
      if (activeCopy.current === attempt) {
        activeCopy.current = null;
        setCopying(false);
      }
    }
  };
  const isCopied = (field: string, text: string) => copied?.field === field && copied.text === text;

  const hostname = record.name || record.host;
  const isApex = record.host === "@";
  /** The FQDN fallback, only when it actually says something the host doesn't. */
  const fqdn = record.name && record.name !== record.host ? record.name : null;
  const hasCopied =
    isCopied("host", record.host) ||
    isCopied("value", record.value) ||
    (!!fqdn && isCopied("fqdn", fqdn));
  // A www→apex alias (`www.example.com` CNAME → `example.com`) vs a CNAME that
  // points at the edge: only the alias' target is a suffix of its own name.
  const isAliasCname =
    record.type === "CNAME" && !!record.value && hostname.endsWith(`.${record.value}`);

  // A challenge TXT lives at `_openship-challenge.<domain>`, so its purpose line
  // must name the DOMAIN being verified — "you own _openship-challenge.x.com"
  // reads as nonsense.
  const verifiedHostname = hostname.replace(/^_[^.]+\./, "");

  const isAddress = record.type === "A" || record.type === "AAAA";
  const purpose =
    isAddress
      ? interpolate(r.purposeA, { hostname })
      : record.type === "TXT"
        ? interpolate(r.purposeTxt, { hostname: verifiedHostname })
        : record.type === "ALIAS" || isAliasCname
          ? interpolate(r.purposeCnameAlias, { hostname, target: record.value })
          : interpolate(r.purposeCname, { hostname });

  return (
    <div className="overflow-hidden rounded-xl border border-border/50 bg-muted/20">
      <div className="flex items-start gap-2.5 px-4 pt-3.5">
        <span className="mt-px shrink-0 rounded-md bg-foreground px-2 py-0.5 text-xs font-bold tracking-wide text-background">
          {record.type}
        </span>
        <p className="text-sm leading-relaxed text-muted-foreground">{customPurpose ?? purpose}</p>
      </div>

      <div className="space-y-1 px-4 py-3">
        <FieldRow label={r.fieldType} value={record.type} />
        <FieldRow
          label={r.fieldName}
          value={record.host}
          copied={isCopied("host", record.host)}
          copying={copying}
          onCopy={() => copy(record.host, "host")}
          secondary={
            isApex ? (
              <span className="text-xs text-muted-foreground/70">{r.apexHint}</span>
            ) : fqdn ? (
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground/70">
                {r.fullName}
                <button
                  type="button"
                  onClick={() => copy(fqdn, "fqdn")}
                  aria-disabled={copying || undefined}
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 font-mono text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  title={r.copy}
                >
                  {fqdn}
                  {isCopied("fqdn", fqdn) ? (
                    <UiIcon name="check" className="size-3 text-success" />
                  ) : (
                    <UiIcon name="copy" className="size-3" />
                  )}
                </button>
              </span>
            ) : null
          }
        />
        <FieldRow
          label={r.fieldValue}
          value={record.value}
          placeholder={record.type === "A" ? d.serverIpPlaceholder : undefined}
          wrap={record.type === "TXT"}
          copied={isCopied("value", record.value)}
          copying={copying}
          onCopy={() => copy(record.value, "value")}
        />
        {record.type !== "ALIAS" && <FieldRow label={r.fieldTtl} value={r.ttlValue} muted />}
      </div>

      <p role="status" className={copyError ? "px-4 pb-3 text-xs text-danger" : "sr-only"}>
        {copyError
          ? t.projectSettings.advanced.projectMenu.copyFailed
          : hasCopied
            ? t.settings.common.copied
            : ""}
      </p>

      {isAddress ? (
        <p className="border-t border-border/40 px-4 py-2.5 text-xs leading-relaxed text-muted-foreground/80">
          {r.proxyNote}
        </p>
      ) : null}
    </div>
  );
}

function FieldRow({
  label,
  value,
  placeholder,
  secondary,
  copied,
  copying,
  onCopy,
  wrap,
  muted,
}: {
  label: string;
  value: string;
  placeholder?: string;
  secondary?: React.ReactNode;
  copied?: boolean;
  copying?: boolean;
  onCopy?: () => void;
  /** Long values (TXT tokens) wrap instead of truncating. */
  wrap?: boolean;
  /** Informational value (TTL) — no box emphasis. */
  muted?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] items-start gap-2">
      <span className="pt-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground/70">
        {label}
      </span>
      <div className="min-w-0">
        <div
          className={`flex items-start gap-2 rounded-lg px-2.5 py-1.5 ${
            muted ? "" : "bg-background/70"
          }`}
        >
          <code
            className={`min-w-0 flex-1 text-sm ${
              muted ? "text-muted-foreground" : "font-medium text-foreground"
            } ${wrap ? "break-all" : "truncate"}`}
          >
            {value || (
              <span className="font-normal text-muted-foreground/60">{placeholder ?? "—"}</span>
            )}
          </code>
          {onCopy && value ? (
            <button
              type="button"
              onClick={onCopy}
              aria-disabled={copying || undefined}
              className="-me-1 shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              title={t.deploy.dns.record.copy}
            >
              {copied ? <UiIcon name="check" className="size-3.5 text-success" /> : <UiIcon name="copy" className="size-3.5" />}
            </button>
          ) : null}
        </div>
        {secondary ? <div className="mt-1 px-2.5">{secondary}</div> : null}
      </div>
    </div>
  );
}
