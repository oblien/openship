"use client";

import Link from "next/link";
import { useCallback, useState, type ReactNode } from "react";
import { senderMxValue, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { DnsRecordsView, type DisplayDnsRecord } from "@/components/shared/DnsRecordsView";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSendingApi } from "../mail-sending-context";
import { DnsRecordsPanel } from "./_shared/dns-records-panel";
import { StatusPill, type PillTone } from "./_shared/status-pill";

const stateTone: Record<SendingDomainStatus["state"], PillTone> = {
  pending_dns: "warning",
  verifying: "info",
  ready: "success",
  verification_failed: "danger",
  disabled: "neutral",
};

const recordTone: Record<SendingDomainStatus["records"][number]["status"], PillTone> = {
  pending: "warning",
  verified: "success",
  lookup_error: "danger",
};

function displaySenderRecord(record: SendingDomainStatus["records"][number]) {
  return record.type === "MX" ? { ...record, ...senderMxValue(record.value) } : record;
}

export function senderDnsComplete(sender: SendingDomainStatus) {
  return sender.state === "ready" && sender.records.every(record => record.status === "verified");
}

export function awaitingSenderActivation(sender: SendingDomainStatus) {
  return sender.state === "verifying" && sender.records.length > 0 && sender.records.every(record => record.status === "verified");
}

export function SenderDomainVerification({ sender, disabled = false, onVerified, limit, children, picker, addDomain, dnsHref, view = "sending" }: {
  sender: SendingDomainStatus;
  view?: "sending" | "dns";
  picker?: ReactNode;
  addDomain?: ReactNode;
  dnsHref?: string;
  disabled?: boolean;
  onVerified(sender: SendingDomainStatus): void;
  limit?: ReactNode;
  children?: ReactNode;
}) {
  const sendingApi = useSendingApi();
  const { t, locale } = useI18n();
  const copy = t.emails.cloudClient.verification;
  const { busy, error, execute } = useScopedMutation();
  const [reviewing, setReviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const trackApplying = useCallback((_: string, pending: boolean) => setApplying(pending), []);
  const [verified, setVerified] = useState<SendingDomainStatus>();
  const checked = Date.parse(sender.checkedAt);
  const checkedAt = (verified === sender || dnsHref) && Number.isFinite(checked) ? new Date(checked) : undefined;
  const awaitingActivation = awaitingSenderActivation(sender);
  const stateLabel = {
    pending_dns: t.emails.cloudClient.awaitingDns,
    verifying: awaitingActivation ? t.emails.cloudClient.activating : copy.verifying,
    ready: copy.ready,
    verification_failed: copy.failed,
    disabled: t.emailsAdmin.domains.disabled,
  }[sender.state];
  const unresolved = sender.records.filter(record => record.status !== "verified");
  const confirmed = sender.records.length - unresolved.length;
  const pending = sender.state === "pending_dns" || sender.state === "verifying";
  const dnsHint = awaitingActivation ? t.emails.cloudClient.testDelivery.activating
    : sender.state === "pending_dns" ? t.emails.cloudClient.domainWizard.senderNext : copy.propagationHint;

  async function verify() {
    const result = await execute(() => sendingApi.verify(sender.id));
    if (!result) return;
    setVerified(result);
    onVerified(result);
  }

  const dns = view === "dns";
  const verifyAction = (
    <Button type="button" variant={dnsHref ? "ghost" : "secondary"} size="sm" disabled={applying || busy || disabled || sender.state === "disabled"} onClick={verify}>
      {(busy || dnsHref) && <Icon name="refresh" className={busy ? "motion-safe:animate-spin" : undefined} />}
      {busy ? copy.checking : t.emailsAdmin.dns.verify}
    </Button>
  );

  const setup = <>
    <SenderDnsSetup sender={sender} view={view} />
    {sender.state === "ready" && (dns || reviewing) &&
      <SenderDeliverabilityPanel key={sender.id} sender={sender} disabled={disabled || busy} onApplyingChange={trackApplying} />}
  </>;

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className={picker ? "min-w-0 w-full space-y-3" : "flex min-w-0 flex-wrap items-center gap-2"}>
          {picker ?? <h2 className="min-w-0 break-words text-lg font-medium">{dns ? t.emailsAdmin.dns.heading : !dnsHref && sender.state === "pending_dns"
            ? interpolate(t.emailsAdmin.domains.pendingTitle, { domain: sender.domain })
            : <bdi>{sender.domain}</bdi>}</h2>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <StatusPill tone={stateTone[sender.state]} className={picker ? "px-2.5 py-1 text-sm" : undefined}>{stateLabel}</StatusPill>
            {addDomain}
          </div>
        </div>
        {dns && verifyAction}
      </div>
      {dnsHref && sender.state !== "ready" && sender.state !== "disabled" && unresolved.length > 0 && (
        <ul className="divide-y divide-border/60 rounded-xl bg-muted/50 px-3 text-sm">
          {unresolved.map(record => (
            <li key={record.type + ":" + record.name} className="space-y-1.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{record.type}</span>
                <StatusPill tone={recordTone[record.status]} className="whitespace-normal text-sm">{copy.records[record.status]}</StatusPill>
              </div>
              <bdi dir="ltr" className="block font-mono [overflow-wrap:anywhere]">{record.name}</bdi>
            </li>
          ))}
        </ul>
      )}
      {dnsHref && awaitingActivation && <p className="text-sm text-muted-foreground">{dnsHint}</p>}
      {!dns && limit}
      {!dns && <fieldset disabled={busy || disabled} className="flex min-w-0 flex-wrap items-center gap-2 border-t border-border/60 pt-4 [&>a]:grow [&>button]:grow">
        {dnsHref ? <Button asChild variant="secondary"><Link href={dnsHref} scroll={false}>
          <Icon name="file-text" />{t.emailsAdmin.overview.reviewDns}
        </Link></Button> : sender.state !== "ready" && verifyAction}
        {children}
      </fieldset>}
      {!dnsHref && pending && !checkedAt && <p className="text-sm text-muted-foreground">
        {dns || awaitingActivation || sender.state === "pending_dns" ? dnsHint : t.emails.cloudClient.testDelivery.verifyFirst}
      </p>}
      {dnsHref ? (
        <div className="flex flex-wrap items-center justify-between gap-1 text-sm text-muted-foreground">
          <span role="status">
            <span className="sr-only">{stateLabel}</span>
            {checkedAt && <time dateTime={checkedAt.toISOString()}>
              {interpolate(copy.checkedAt, { time: checkedAt.toLocaleString(locale, { dateStyle: "short", timeStyle: "short" }) })}
            </time>}
          </span>
          {sender.state !== "disabled" && verifyAction}
        </div>
      ) : (
        <div role="status" aria-atomic="true" className={busy || error || verified !== sender ? "sr-only" : "text-sm"}>
          {busy ? copy.checking : !error && verified === sender && <>
            <p className="font-medium">{stateLabel}{pending && sender.records.length > 0 && <> · {interpolate(copy.progress, {
              confirmed: confirmed.toLocaleString(locale), total: sender.records.length.toLocaleString(locale),
            })}</>}</p>
            {checkedAt && <p className="mt-1 text-muted-foreground">
              {pending && <>{dnsHint} </>}
              <time dateTime={checkedAt.toISOString()}>{interpolate(copy.checkedAt, {
                time: checkedAt.toLocaleString(locale, { dateStyle: "short", timeStyle: "medium" }),
              })}</time>
            </p>}
          </>}
        </div>
      )}
      {!dnsHref && sender.reason && !busy && !error && <p className="text-sm text-muted-foreground">{sender.reason}</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {!dnsHref && (!dns && sender.state === "ready" ? (
        <details onToggle={event => setReviewing(event.currentTarget.open)}>
          <DisclosureSummary className="text-sm text-muted-foreground">{t.emailsAdmin.dns.heading}</DisclosureSummary>
          <div className="mt-3 space-y-3">{!dns && verifyAction}{setup}</div>
        </details>
      ) : setup)}
    </section>
  );
}

export function senderRecordRows(
  sender: Pick<SendingDomainStatus, "records">,
  labels: Record<keyof typeof recordTone | "bounceMx", string>,
): DisplayDnsRecord[] {
  return sender.records.map(record => ({
    ...displaySenderRecord(record),
    ...(record.type === "MX" && { note: labels.bounceMx }),
    badge: <StatusPill tone={recordTone[record.status]}>{labels[record.status]}</StatusPill>,
  }));
}

export function senderDnsProvider(sender: SendingDomainStatus, sendingApi: Pick<typeof managedMailApi, "senderDnsPlan" | "senderDnsApply">) {
  return {
    reloadKey: sender.id,
    refreshKey: Date.parse(sender.checkedAt) || 0,
    plan: (credentialId: string) => sendingApi.senderDnsPlan(sender.id, credentialId).then(r => r.data),
    apply: (planId: string) => sendingApi.senderDnsApply(sender.id, planId).then(r => r.data),
  };
}

function SenderDnsSetup({ sender, view }: { sender: SendingDomainStatus; view: "sending" | "dns" }) {
  const sendingApi = useSendingApi();
  const { t } = useI18n();
  if (!sender.records.length) return <p className="text-sm text-muted-foreground">
    {interpolate(t.emailsAdmin.dns.noRecordsFor, { domain: sender.domain })}
  </p>;

  const records = senderRecordRows(sender, t.emails.cloudClient.verification.records);
  const complete = senderDnsComplete(sender);
  const manual = view === "dns" || complete
    ? <DnsRecordsPanel complete={complete} records={records} domain={sender.domain} />
    : <DnsRecordsView records={records} columns={1} />;
  return complete || sender.state === "disabled" ? manual : (
    <DnsSetup layout="methods" compact hostname={sender.domain} {...senderDnsProvider(sender, sendingApi)}>{manual}</DnsSetup>
  );
}

/** Only mount on the selected domain's DNS screen. Optional records never
 * participate in sender readiness, key issuance or the incoming MX cutover. */
export function SenderDeliverabilityPanel({ sender, disabled, onApplyingChange }: {
  sender: SendingDomainStatus;
  disabled: boolean;
  onApplyingChange(hostname: string, applying: boolean): void;
}) {
  const api = useSendingApi();
  const { t } = useI18n();
  const copy = t.emails.cloudClient.returnPath;
  const labels = t.emails.cloudClient.verification.records;
  const { id, domain } = sender;
  const check = useScopedResource(useCallback(() => api.deliverability(sender.id), [api, sender]));
  const enable = useScopedMutation();
  const [applying, setApplying] = useState(false);
  const [revision, setRevision] = useState(0);
  const reportApplying = useCallback((host: string, pending: boolean) => {
    setApplying(pending);
    onApplyingChange(host, pending);
  }, [onApplyingChange]);
  const data = check.data;
  if (check.loading) return <p role="status" className="text-sm text-muted-foreground">{t.emails.cloudClient.verification.checking}</p>;
  if (check.error) return <p role="alert" className="text-sm text-danger">
    {check.error} <Button size="sm" variant="ghost" onClick={check.refresh}>{t.actions.retry}</Button>
  </p>;
  if (!data || data.id !== id || data.domain !== domain) return null;
  const { returnPath: path, dmarc } = data;
  const busy = applying || check.refreshing || enable.busy || disabled;
  const suggestion = dmarc.status === "missing" && dmarc.name === "_dmarc." + domain && dmarc.suggestedValue;
  const canEnable = path.status === "available" || path.status === "failed";
  const canPublish = path.status === "pending_dns";
  const showRecords = path.status !== "conflict" && path.status !== "lookup_error";
  const records = showRecords && <DnsRecordsPanel domain={path.host} records={senderRecordRows(path, labels)}
    complete={path.records.every(r => r.status === "verified")} />;
  async function activate() {
    const result = await enable.execute(() => api.enableReturnPath(id));
    if (result) check.refresh();
  }
  return <section className="min-w-0 space-y-3 border-t border-border/60 pt-4 text-sm">
    {!path.required && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{copy.title}</h3>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => { enable.setError(null); check.refresh(); setRevision(value => value + 1); }}>
            {check.refreshing ? t.emails.cloudClient.verification.checking : copy.check}
          </Button>
          {canEnable && <Button size="sm" disabled={busy} onClick={activate}>{copy.enable}</Button>}
        </div>
      </div>
      <p role="status" className="text-muted-foreground">{copy[path.status]}</p>
      {enable.error && <p role="alert" className="text-danger">{enable.error}</p>}
      {canPublish ? <fieldset className="min-w-0" disabled={busy}>
        <DnsSetup layout="methods" compact hostname={domain} reloadKey={id + ":return-path"} refreshKey={revision} onApplyingChange={reportApplying}
          plan={credentialId => api.returnPathDnsPlan(id, credentialId).then(r => r.data)}
          apply={planId => api.returnPathDnsApply(id, planId).then(r => r.data)}>
          {records}
        </DnsSetup>
      </fieldset> : records}
    </>}
    <p className="break-words text-muted-foreground">
      {copy.dmarc[dmarc.status]} <bdi dir="ltr" className="font-mono">{dmarc.name}</bdi>
    </p>
    {suggestion && <DnsRecordsView columns={1} records={[{ name: dmarc.name, type: "TXT", value: suggestion }]} />}
  </section>;
}
