"use client";

import { getCredentialProvider, isRoutingDnsProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import type { DnsPlanResult, DnsProvisionResult, DnsRecordOutcome, DnsRecordPlan } from "@/lib/api/dns";
import { DnsRecordField, DnsRecordType, RecordCopy } from "./DnsRecordsView";

type ReviewRow = Pick<DnsRecordPlan, "name" | "type" | "priority" | "current"> & {
  action: DnsRecordPlan["action"] | DnsRecordOutcome["outcome"];
  desired?: string;
  error?: string;
};

function reviewRows(plan: DnsPlanResult, result: DnsProvisionResult | null): ReviewRow[] {
  // A successful write triggers a fresh read. Prefer its confirmed values to the write log.
  if (!result || (result.provisioned && plan.records.length && plan.records.every(row => row.action === "in-sync"))) {
    return plan.records;
  }
  return result.records.map((record, index) => {
    // Only a partial, single-use review retains its original plan. Other flows
    // already fetched a new snapshot, which may have different records.
    const original = plan.planId && !result.provisioned ? plan.records[index] : undefined;
    const matching = original && original.name === record.name && original.type === record.type;
    if (record.action === "conflict" && matching && original.action === "conflict") return original;
    return {
      name: record.name,
      type: record.type,
      action: record.action === "in-sync" ? "in-sync" : record.outcome,
      priority: matching ? original.priority : undefined,
      error: record.error,
    };
  });
}

function RecordRows({ rows }: { rows: ReviewRow[] }) {
  const { t } = useI18n();
  const c = t.autoDns;
  const labels = {
    create: c.actionCreate,
    update: c.actionUpdate,
    adopt: c.actionAdopt,
    conflict: c.actionConflict,
    "in-sync": c.actionInSync,
    applied: c.outcomeApplied,
    failed: c.outcomeFailed,
    skipped: c.outcomeSkipped,
  };

  return (
    <ul className="@container/records min-w-0 divide-y divide-border/50">
      {rows.map(({ action, type, name, priority, current, desired, error }, index) => {
        const conflict = action === "conflict";
        const done = action === "applied" || action === "in-sync";
        const tone = done ? "bg-success-bg text-success"
          : action === "failed" ? "bg-danger-bg text-danger"
          : conflict || action === "adopt" ? "bg-warning-bg text-warning"
          : "bg-muted text-foreground";
        return (
          <li key={JSON.stringify([type, name, index])} className="min-w-0 py-3.5">
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 @min-[30rem]/records:grid-cols-[auto_minmax(0,1fr)_auto]">
              <div className="flex flex-wrap items-center gap-2">
                <DnsRecordType type={type} priority={priority} />
              </div>
              <span className={`inline-flex items-center gap-1 justify-self-end rounded-full @min-[30rem]/records:col-start-3 px-2.5 py-1 text-xs font-medium ${tone}`}>
                {done && <Icon name="check" className="size-3.5" />}
                {labels[action]}
              </span>
              <div className="col-span-full flex min-w-0 items-center gap-1 @min-[30rem]/records:col-start-2 @min-[30rem]/records:col-end-3 @min-[30rem]/records:row-start-1">
                <bdi dir="ltr" className="break-all text-sm font-medium">{name}</bdi>
                {desired !== undefined && <RecordCopy label={t.widgets.shared.dnsRecords.name} value={name} className="shrink-0" />}
              </div>
            </div>
            {desired !== undefined && (
              <dl className="mt-1 grid min-w-0 gap-x-5 rounded-xl bg-muted/45 px-3.5 @min-[34rem]/records:grid-cols-2 [&>*:only-child]:col-span-full">
                {current !== undefined && !done && (
                  <DnsRecordField label={c.currentValue} value={current} copyable={!conflict} />
                )}
                <DnsRecordField
                  label={conflict ? c.requiredValue : done ? t.widgets.shared.dnsRecords.value : c.desiredValue}
                  value={desired}
                />
              </dl>
            )}
            {error && <p className="mt-1 break-words text-sm text-danger">{error}</p>}
          </li>
        );
      })}
    </ul>
  );
}

/** The catalogue's brand label ("DigitalOcean"), so an id is never title-cased by guess. */
function displayProvider(provider?: string): string {
  if (!provider) return "";
  return (
    getCredentialProvider(provider)?.label ?? provider.charAt(0).toUpperCase() + provider.slice(1)
  );
}

export interface DnsChangeReviewProps {
  plan: DnsPlanResult;
  hostname?: string;
  selectedConnection?: boolean;
  /** New domains can connect a provider, but records are applied once saved. */
  canConfigure?: boolean;
  loading: boolean;
  applying: boolean;
  result: DnsProvisionResult | null;
  applyError: string | null;
  onApply(): void;
  onReload(): void;
}

/** Review only. Applying always sends the original plan, never a filtered record list. */
export function DnsChangeReview({
  plan, hostname, selectedConnection, canConfigure = true, loading, applying, result, applyError, onApply, onReload,
}: DnsChangeReviewProps) {
  const { t } = useI18n();
  const c = t.autoDns;
  const rows = reviewRows(plan, result);
  const conflicts = rows.filter(row => row.action === "conflict");
  const inPlace = rows.filter(row => row.action === "in-sync");
  const changes = rows.filter(row => row.action !== "conflict" && row.action !== "in-sync");
  const ready = plan.records.some(row => row.action === "create" || row.action === "update" || row.action === "adopt");
  const busy = loading || applying;
  const showApply = canConfigure && ready && !(result && plan.planId);
  const showReview = !conflicts.length || changes.length > 0 || inPlace.length > 0 || !!result;
  const zoneInPicker = selectedConnection && hostname === plan.zoneName && plan.provider && isRoutingDnsProvider(plan.provider);
  const repoint = changes.some(row => row.action === "adopt");
  const mailChange = changes.some(row => row.type === "MX" && (row.action === "update" || row.action === "adopt"));
  const checkAgain = (
    <Button type="button" variant="secondary" className="h-auto min-h-10 whitespace-normal" disabled={busy} onClick={onReload}>
      <Icon name={loading ? "spinner" : "refresh"} className={loading ? "motion-safe:animate-spin" : ""} />
      {c.checkAgain}
    </Button>
  );

  return (
    <div className="@container/plan min-w-0 space-y-4" aria-busy={busy}>
      {!zoneInPicker && (
        <div>
          <p className="break-words text-base font-semibold">
            {interpolate(c.managedBy, { provider: displayProvider(plan.provider), zone: plan.zoneName ?? "" })}
          </p>
          {!selectedConnection && plan.credentialName && <p className="mt-1 break-words text-sm text-muted-foreground">
            {c.connection.connection} · {plan.credentialName}
          </p>}
        </div>
      )}
      {!canConfigure && <p className="text-sm text-muted-foreground">{c.preDeployHint}</p>}
      {applyError && <p role="alert" className="break-words text-sm text-danger">{applyError}</p>}

      <div className={`grid min-w-0 grid-cols-1 items-start gap-4${conflicts.length && showReview
        ? " @min-[54rem]/plan:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]" : ""}`}>
        {conflicts.length > 0 && (
          <section className="min-w-0 rounded-2xl bg-card p-5 @min-[54rem]/plan:order-last">
            <div className="flex items-center gap-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-warning-bg text-warning">
                <Icon name="warning" className="size-4" />
              </span>
              <h3 className="text-base font-semibold">{c.conflictTitle}</h3>
            </div>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{c.conflictNote}</p>
            <RecordRows rows={conflicts} />
            {conflicts.some(row => row.type === "MX") && <p className="mb-4 text-sm leading-relaxed">{c.mxChange}</p>}
            <div className="flex flex-wrap items-center gap-2 [&>*]:grow">
              {plan.provider === "cloudflare" && (
                <Button asChild variant="secondary" className="h-auto min-h-10 whitespace-normal">
                  <a href="https://dash.cloudflare.com/?to=/:account/:zone/dns/records" target="_blank" rel="noopener noreferrer">
                    {c.openCloudflare}<Icon name="arrow-up-right" />
                  </a>
                </Button>
              )}
              {checkAgain}
            </div>
          </section>
        )}

        {showReview && (
          <section className="min-w-0 divide-y divide-border/50 rounded-2xl bg-card px-5">
            {(changes.length > 0 || result) && (
              <div className={changes.length ? "pt-5" : "py-4"}>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold" aria-live="polite">
                    {result ? result.provisioned ? c.resultDone : c.resultPartial : c.changes}
                  </h3>
                  {!result && (
                    <span className="rounded-full bg-muted px-2.5 py-0.5 text-sm font-medium">{changes.length}</span>
                  )}
                </div>
                {result?.reason && <p role="status" className="mt-1 break-words pb-3 text-sm text-muted-foreground">{result.reason}</p>}
                {(repoint || mailChange) && (
                  <p className="mt-2 text-sm leading-relaxed text-warning">{mailChange ? c.mxChange : c.repointNote}</p>
                )}
                {changes.length > 0 && <RecordRows rows={changes} />}
              </div>
            )}
            {inPlace.length > 0 && (
              <details className="py-3">
                <DisclosureSummary valueLabel={inPlace.length} className="text-sm font-medium">
                  <span className="flex items-center gap-2">
                    <Icon name="check-circle" className="size-4 text-success" />
                    {inPlace.length === rows.length ? c.allInPlace : c.actionInSync}
                  </span>
                </DisclosureSummary>
                <RecordRows rows={inPlace} />
              </details>
            )}
            {(!conflicts.length || showApply) && (
              <div className="flex flex-wrap items-center justify-end gap-2 py-4 @max-[25rem]/plan:[&>*]:grow">
                {!conflicts.length && checkAgain}
                {showApply && (
                  <Button type="button" onClick={onApply} disabled={busy} className="h-auto min-h-10 whitespace-normal">
                    <Icon name={applying ? "spinner" : "check"} className={applying ? "motion-safe:animate-spin" : ""} />
                    {applying ? c.applying : result ? c.reapply : conflicts.length ? c.applyOther : c.apply}
                  </Button>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
