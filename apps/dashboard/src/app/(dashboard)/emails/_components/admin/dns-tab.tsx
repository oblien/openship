"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

/**
 * DNS tab - per-domain reference of the records this mail server expects,
 * plus a live "are they published?" check.
 *
 * A mail server can host multiple domains, so the tab is scoped by a domain
 * picker:
 *   - primary install domain → records come from the install-time
 *     `status.dnsRecords` (A/AAAA/MX/SPF/DKIM/DMARC).
 *   - additional domains      → records come from
 *     `mailAdminApi.domains.getDns` (MX/SPF/DKIM?/DMARC).
 * The verification scan runs on demand against the selected domain.
 */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  mailAdminApi,
  getApiErrorMessage,
  type AdminDomain,
  type DnsCheck,
  type DnsCheckStatus,
  type DnsRecords,
  type DnsScanResult,
  type MailSetupStatus,
} from "@/lib/api";
import { isManagedMailId } from "@repo/contracts/managed-mail";
import { MailboxSendingButton, useSenderDomain, useSenderDomains } from "./sender-domain-form";
import { SenderDeliverabilityPanel, senderDnsComplete, senderDnsProvider, senderRecordRows } from "./sender-domain-verification";
import { useSendingApi } from "../mail-sending-context";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { Button } from "@/components/ui/button";
import { StatusPill } from "./_shared/status-pill";
import { Skeleton } from "./_shared/skeleton";
import { SenderDomainDetailSkeleton } from "./sender-domain-skeleton";
import { DnsReviewHeader } from "./_shared/dns-review-header";
import { inboxDnsProvider, mailboxDnsProvider } from "../inbox-dns-setup";
import { recordsToList, type DisplayDnsRecord } from "@/components/shared/DnsRecordsView";
import { DnsSetup, type ReviewedDnsSource } from "@/components/shared/DnsSetup";
import { DnsRecordsPanel } from "./_shared/dns-records-panel";
import { SectionCard } from "./_shared/section-card";
import { DomainPicker } from "./_shared/domain-picker";
import { useI18n, interpolate } from "@/components/i18n-provider";

interface DnsTabProps {
  status: MailSetupStatus;
  serverId: string;
  primaryDomain: string;
  selectedDomain: string;
  onSelectDomain: (domain: string) => void;
}

export function DnsTab({
  status,
  serverId,
  primaryDomain,
  selectedDomain,
  onSelectDomain,
}: DnsTabProps) {
  const { t } = useI18n();

  const hosted = isManagedMailId(serverId);
  const inboxes = useScopedResource(useCallback(() => mailAdminApi.domains.list(serverId), [serverId]));
  const senders = useSenderDomains(hosted);
  const inboxesByName = inboxes.data?.domains.map(row => row.domain) ?? [];
  const names = [...new Set([...(primaryDomain ? [primaryDomain] : []), ...inboxesByName, ...(senders.data ?? []).map(row => row.domain)])];
  const activeDomain = selectedDomain || primaryDomain || names[0] || "";
  const isPrimary = !!primaryDomain && activeDomain === primaryDomain;
  const inbox = inboxes.data?.domains.find(row => row.domain === activeDomain);
  const hasInboxDomain = isPrimary || !!inbox;

  useEffect(() => {
    if (!hosted && selectedDomain && inboxes.data && !hasInboxDomain) onSelectDomain(primaryDomain);
  }, [hosted, selectedDomain, inboxes.data, hasInboxDomain, primaryDomain, onSelectDomain]);

  const records = useScopedResource(useCallback(async () => {
    if (!activeDomain || (hosted && !hasInboxDomain)) return null;
    if (isPrimary) return (status.dnsRecords as unknown as DnsRecords) ?? null;
    return (await mailAdminApi.domains.getDns(serverId, activeDomain)).records;
  }, [activeDomain, hosted, hasInboxDomain, isPrimary, serverId, status.dnsRecords]));

  const mailProvider = isPrimary && hosted
    ? inboxDnsProvider(serverId, { domain: activeDomain, stage: "receiving" })
    : mailboxDnsProvider(serverId, activeDomain);
  const [applying, setApplying] = useState(false);
  const trackApplying = useCallback((_: string, pending: boolean) => setApplying(pending), []);
  const picker = (
    <DomainPicker
      compact
      disabled={applying}
      label={t.emailsAdmin.dns.domainLabel}
      value={activeDomain}
      domains={names}
      onChange={onSelectDomain}
      loading={inboxes.loading || (hosted && senders.loading)}
      loadingLabel={t.emailsAdmin.dns.loading}
    >
      {isPrimary && <span className="text-xs text-muted-foreground">{t.emailsAdmin.dns.primary}</span>}
    </DomainPicker>
  );

  const review = { domain: activeDomain, serverId, records, mailProvider, picker, applying, trackApplying };

  return (
    <div className="min-w-0 space-y-5">
      {inboxes.error && (
        <p role="alert" className="text-sm text-danger">
          {inboxes.error} <Button size="sm" variant="ghost" onClick={inboxes.refresh}>{t.actions.retry}</Button>
        </p>
      )}
      {!activeDomain ? picker : hosted ? (
        <HostedDomainDns key={serverId + ":" + activeDomain} {...review} domains={senders}
          primary={isPrimary} inbox={inbox} inboxes={inboxes} />
      ) : (
        <SelfHostedDomainDns key={serverId + ":" + activeDomain} {...review} />
      )}
    </div>
  );
}

interface DomainReviewProps {
  domain: string;
  serverId: string;
  records: ReturnType<typeof useScopedResource<DnsRecords | null>>;
  mailProvider: ReviewedDnsSource;
  picker: ReactNode;
  applying: boolean;
  trackApplying: (hostname: string, pending: boolean) => void;
}

function SelfHostedDomainDns({ domain, serverId, records, mailProvider, picker, applying, trackApplying }: DomainReviewProps) {
  const { t } = useI18n();
  const [scan, setScan] = useState<DnsScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState<string | null>(null);

  async function runScan() {
    setScanning(true);
    setScanErr(null);
    try {
      setScan(await mailAdminApi.dns.scan(serverId, domain));
    } catch (err) {
      setScanErr(getApiErrorMessage(err, t.emailsAdmin.dns.scanFailed));
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="min-w-0 space-y-5">
      <DnsReviewHeader
        title={t.emailsAdmin.dns.heading}
        domain={picker}
        actions={
          <Button type="button" size="sm" variant="secondary" onClick={runScan} disabled={scanning || applying}>
            <UiIcon name="refresh" className={scanning ? "motion-safe:animate-spin" : ""} />
            {scan ? t.emailsAdmin.dns.rescan : t.emails.cloudClient.domainWizard.verifyDns}
          </Button>
        }
      />
      <DnsSetup layout="methods" hostname={domain} {...mailProvider} onApplyingChange={trackApplying}>
        <DnsRecordsPanel domain={domain} zone={domain} records={records.data ? recordsToList(records.data) : undefined}>
          {records.loading ? <Skeleton className="h-20 w-full" />
            : <p className="text-sm text-muted-foreground">{records.error ?? interpolate(t.emailsAdmin.dns.noRecordsFor, { domain })}</p>}
        </DnsRecordsPanel>
      </DnsSetup>

      {(scan || scanning || scanErr) && <SectionCard
        title={t.emailsAdmin.dns.checkTitle}
        description={interpolate(t.emailsAdmin.dns.checkDesc, { domain })}
        icon="shield-check"
        density="split"
      >
        {scanErr && (
          <div className="px-5 py-3 text-sm text-danger border-b border-border/40 bg-danger-bg">
            {scanErr}
          </div>
        )}
        {scanning && scan === null ? (
          <div className="px-5 py-10 flex items-center justify-center">
            <UiIcon name="spinner" className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : !scan ? null : scan.checks.length === 0 ? (
          <div className="px-5 py-10 text-center">
            <UiIcon name="globe"
              className="size-7 text-muted-foreground/60 mx-auto mb-3"
            />
            <p className="text-sm text-muted-foreground">
              {interpolate(t.emailsAdmin.dns.noRecordsVerify, { domain })}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border/40">
            {scan.checks.map((c) => (
              <DnsCheckRow key={c.key} check={c} />
            ))}
          </div>
        )}
      </SectionCard>}
    </div>
  );
}

function HostedDomainDns({
  domain, serverId, records, mailProvider, primary, inbox, inboxes, domains, picker, applying, trackApplying,
}: DomainReviewProps & {
  primary: boolean;
  inbox?: AdminDomain;
  inboxes: { loading: boolean; error: string | null; refresh(): void };
  domains: ReturnType<typeof useSenderDomains>;
}) {
  const sendingApi = useSendingApi();
  const { t } = useI18n();
  const mail = t.emails.cloudClient;
  const inboxesPending = inboxes.loading || !!inboxes.error;
  const hasInboxDomain = primary || !!inbox;
  const receiveEnabled = !!inbox?.active && inbox.mailboxes > 0;
  const identity = domains.data?.find(item => item.domain === domain);
  const sender = useSenderDomain(identity?.id);
  const scan = useScopedResource(useCallback(() => hasInboxDomain ? mailAdminApi.dns.scan(serverId, domain) : Promise.resolve(null), [serverId, domain, hasInboxDomain]));
  const verification = useScopedMutation();
  const mx = scan.data?.checks.find(check => check.key === "mx");
  const aaaa = scan.data?.checks.find(check => check.key === "aaaa");
  const sending = sender.data;
  const loading = records.loading || domains.loading || sender.loading || scan.loading;
  const busy = scan.refreshing || verification.busy;
  const hostRows: DisplayDnsRecord[] = records.data ? recordsToList(records.data).map(rec => {
    if (rec === records.data?.aaaa) return {
      ...rec,
      note: aaaa?.message,
      badge: aaaa?.status === "pass" && <StatusPill tone="success">{mail.verification.records.verified}</StatusPill>,
    };
    if (rec !== records.data?.mx) return rec;
    return {
      ...rec,
      note: receiveEnabled || mx?.status === "pass" ? mx?.message : mail.domainWizard.cutover,
      badge: mx?.status === "pass" && <StatusPill tone="success">{mail.verification.records.verified}</StatusPill>,
    };
  }) : [];
  const senderRows = sending ? senderRecordRows(sending, mail.verification.records) : [];
  const rows = [...hostRows, ...senderRows];
  const error = records.error || domains.error || verification.error || sender.error || scan.error;
  const incomingReady = mx?.status === "pass" && (!records.data?.aaaa || aaaa?.status === "pass");
  const complete = !inboxesPending && !error && (!hasInboxDomain || incomingReady)
    && (!identity || (!!sending && senderDnsComplete(sending)));
  // Keep the provider review on the same hostname as the manual records. Never
  // repoint incoming mail during ownership verification or before a mailbox exists.
  const receive = hasInboxDomain && receiveEnabled && hostRows.length > 0;
  const send = sending && sending.state !== "disabled" && senderRows.length > 0;
  const provider = receive && send
    ? {
        ...inboxDnsProvider(serverId, { domain, stage: "receiving", senderId: sending.id }, { acknowledge: !primary }),
        refreshKey: Date.parse(sending.checkedAt) || 0,
      }
    : receive ? mailProvider : send ? senderDnsProvider(sending, sendingApi) : null;
  const panel = rows.length ? <DnsRecordsPanel domain={domain} records={rows} complete={complete} />
    : !error && <p className="text-sm text-muted-foreground">{interpolate(t.emailsAdmin.dns.noRecordsFor, { domain })}</p>;

  async function verify() {
    scan.refresh();
    if (!receiveEnabled) inboxes.refresh();
    if (records.error) records.refresh();
    if (domains.error) domains.refresh();
    if (sender.error) sender.refresh();
    if (identity && !identity.disabled) {
      const checked = await verification.execute(() => sendingApi.verify(identity.id));
      if (checked) sender.update(checked);
    }
  }
  return <div className="min-w-0 space-y-5">
    <DnsReviewHeader
      title={t.emailsAdmin.dns.heading}
      domain={<>{picker}{sending?.state === "ready" && <StatusPill tone="success">{mail.verification.ready}</StatusPill>}</>}
      verified={sending?.state !== "ready" && identity?.ownership === "verified"}
      actions={
        <Button type="button" variant="secondary" size="sm" disabled={applying || busy || loading} onClick={verify}>
          <UiIcon name="refresh" className={busy ? "motion-safe:animate-spin" : ""} />
          {busy ? mail.verification.checking : mail.domainWizard.verifyDns}
        </Button>
      }
    />
    {loading ? <SenderDomainDetailSkeleton dns /> :
      complete || inboxesPending || !provider || records.error || sender.error || domains.error ? panel :
      <DnsSetup hostname={domain} layout="methods" compact {...provider} onApplyingChange={trackApplying}>
        {panel}
      </DnsSetup>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {sending?.state === "ready" && !sender.error &&
      <SenderDeliverabilityPanel key={sending.id} sender={sending} disabled={busy || applying} onApplyingChange={trackApplying} />}
    {sending?.reason && <p role="status" className="text-sm text-muted-foreground">{sending.reason}</p>}
    {hasInboxDomain && !domains.loading && !identity && !domains.error && <MailboxSendingButton domain={domain} />}
  </div>;
}

// ─── Verification row ──────────────────────────────────────────────────────

function DnsCheckRow({ check }: { check: DnsCheck }) {
  const { t } = useI18n();
  const pres = presentation(check.status);
  const statusLabel =
    check.status === "pass"
      ? t.emailsAdmin.dns.pass
      : check.status === "warn"
        ? t.emailsAdmin.dns.warning
        : check.status === "fail"
          ? t.emailsAdmin.dns.fail
          : t.emailsAdmin.dns.unknown;
  const showExpectedActual =
    (check.status === "warn" || check.status === "fail") && check.expected;
  return (
    <div className="flex items-start gap-4 px-5 py-4">
      <div
        className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${pres.iconBg}`}
      >
        <UiIcon name={pres.Icon} className={`size-5 ${pres.iconColor}`} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="text-sm font-medium text-foreground">{check.label}</p>
          <span className="font-mono text-[11px] text-muted-foreground/80">
            {check.recordType} · {check.queriedName}
          </span>
        </div>
        <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
          {check.message}
        </p>
        {showExpectedActual && (
          <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11.5px]">
            <KV label={t.emailsAdmin.dns.expected} value={check.expected} />
            <KV
              label={t.emailsAdmin.dns.actual}
              value={check.actual || t.emailsAdmin.dns.noRecord}
              muted={!check.actual}
            />
          </div>
        )}
      </div>
      <span
        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold shrink-0 ${pres.pill}`}
      >
        {statusLabel}
      </span>
    </div>
  );
}

function KV({
  label,
  value,
  muted,
}: {
  label: string;
  value: string;
  muted?: boolean;
}) {
  return (
    <div className="rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5 min-w-0">
      <p className="text-[10px] uppercase tracking-wide font-medium text-muted-foreground mb-0.5">
        {label}
      </p>
      <p
        className={`font-mono break-all ${
          muted ? "text-muted-foreground/70 italic" : "text-foreground"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function presentation(status: DnsCheckStatus) {
  switch (status) {
    case "pass":
      return {
        Icon: "check" as const,
        iconBg: "bg-success-bg",
        iconColor: "text-success",
        pill: "bg-success-bg text-success",
        label: "Pass",
      };
    case "warn":
      return {
        Icon: "warning" as const,
        iconBg: "bg-warning-bg",
        iconColor: "text-warning",
        pill: "bg-warning-bg text-warning",
        label: "Warning",
      };
    case "fail":
      return {
        Icon: "x-circle" as const,
        iconBg: "bg-danger-bg",
        iconColor: "text-danger",
        pill: "bg-danger-bg text-danger",
        label: "Fail",
      };
    default:
      return {
        Icon: "circle-dashed" as const,
        iconBg: "bg-muted",
        iconColor: "text-muted-foreground",
        pill: "bg-muted text-muted-foreground",
        label: "Unknown",
      };
  }
}
