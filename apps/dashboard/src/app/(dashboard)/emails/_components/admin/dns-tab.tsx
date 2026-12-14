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

import { useCallback, useEffect, useState, type ComponentProps } from "react";
import {
  mailAdminApi,
  getApiErrorMessage,
  type DnsCheck,
  type DnsCheckStatus,
  type DnsRecords,
  type DnsScanResult,
  type MailSetupStatus,
} from "@/lib/api";
import { isManagedMailId } from "@repo/contracts/managed-mail";
import { MailboxSendingButton, useSenderDomain, useSenderDomains } from "./sender-domain-form";
import { senderDnsProvider, senderRecordRows } from "./sender-domain-verification";
import { useSendingApi } from "../mail-sending-context";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { Button } from "@/components/ui/button";
import { StatusPill } from "./_shared/status-pill";
import { Skeleton } from "./_shared/skeleton";
import { SenderDomainDetailSkeleton } from "./sender-domain-skeleton";
import { inboxDnsProvider } from "../inbox-dns-setup";
import { recordsToList, type DisplayDnsRecord } from "@/components/shared/DnsRecordsView";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { DnsRecordsPanel } from "./_shared/dns-records-panel";
import { SectionCard } from "./_shared/section-card";
import { DomainPicker } from "./_shared/domain-picker";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { useMailRailOwnsTabs } from "../../_lib/mail-section";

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
  // Heading lives in the page header in mail view — see ../../_lib/mail-section.
  const hoisted = useMailRailOwnsTabs(serverId);

  const hosted = isManagedMailId(serverId);
  const inboxes = useScopedResource(useCallback(() => mailAdminApi.domains.list(serverId), [serverId]));
  const senders = useSenderDomains(hosted);
  const inboxesByName = inboxes.data?.domains.map(row => row.domain) ?? [];
  const names = [...new Set([...(primaryDomain ? [primaryDomain] : []), ...inboxesByName, ...(senders.data ?? []).map(row => row.domain)])];
  const activeDomain = selectedDomain || primaryDomain || names[0] || "";
  const isPrimary = !!primaryDomain && activeDomain === primaryDomain;
  const hasMailbox = isPrimary || inboxesByName.includes(activeDomain);

  useEffect(() => {
    if (!hosted && selectedDomain && inboxes.data && !hasMailbox) onSelectDomain(primaryDomain);
  }, [hosted, selectedDomain, inboxes.data, hasMailbox, primaryDomain, onSelectDomain]);

  const records = useScopedResource(useCallback(async () => {
    if (!activeDomain || (hosted && !hasMailbox)) return null;
    if (isPrimary) return (status.dnsRecords as unknown as DnsRecords) ?? null;
    return (await mailAdminApi.domains.getDns(serverId, activeDomain)).records;
  }, [activeDomain, hosted, hasMailbox, isPrimary, serverId, status.dnsRecords]));

  const mailProvider = isPrimary && hosted
    ? inboxDnsProvider(serverId, { domain: activeDomain, stage: "receiving" })
    : {
        reloadKey: serverId + ":" + activeDomain,
        plan: () => mailAdminApi.domains.dnsPlan(serverId, activeDomain).then(r => r.data),
        apply: () => mailAdminApi.domains.dnsApply(serverId, activeDomain).then(r => r.data),
      };

  // ── On-demand verification scan ──
  const [scan, setScan] = useState<DnsScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState<string | null>(null);

  useEffect(() => {
    setScan(null);
    setScanErr(null);
  }, [activeDomain]);

  const runScan = useCallback(async () => {
    if (!activeDomain) return;
    setScanning(true);
    setScanErr(null);
    try {
      setScan(await mailAdminApi.dns.scan(serverId, activeDomain));
    } catch (err) {
      setScanErr(getApiErrorMessage(err, t.emailsAdmin.dns.scanFailed));
    } finally {
      setScanning(false);
    }
  }, [serverId, activeDomain]);

  return (
    <div className="space-y-5">
      {!hoisted && !hosted && <Header />}

      {/* Domain picker. Falls back to the install domain while the list is
          still empty, so the tab always has a scope to render. */}
      <DomainPicker
        label={t.emailsAdmin.dns.domainLabel}
        value={activeDomain}
        domains={names}
        onChange={onSelectDomain}
        loading={inboxes.loading || (hosted && senders.loading)}
        loadingLabel={t.emailsAdmin.dns.loading}
      >
        {isPrimary && (
          <span className="text-xs text-muted-foreground/70">{t.emailsAdmin.dns.primary}</span>
        )}
      </DomainPicker>

      {inboxes.error && <p role="alert" className="text-sm text-danger">{inboxes.error} <Button size="sm" variant="ghost" onClick={inboxes.refresh}>{t.actions.retry}</Button></p>}
      {hosted ? activeDomain && (
        <HostedDomainDns key={serverId + ":" + activeDomain} domain={activeDomain} serverId={serverId}
          hasMailbox={hasMailbox} domains={senders} records={records} mailProvider={mailProvider} />
      ) : <>
      <DnsRecordsPanel domain={activeDomain} zone={activeDomain} records={records.data ? recordsToList(records.data) : undefined}>
        {records.loading ? <Skeleton className="h-20 w-full" />
          : <p className="text-sm text-muted-foreground">{records.error ?? interpolate(t.emailsAdmin.dns.noRecordsFor, { domain: activeDomain })}</p>}
      </DnsRecordsPanel>
      {activeDomain && <DnsSetup layout="manual-first" hostname={activeDomain} {...mailProvider} />}

      {/* Published-records verification */}
      <SectionCard
        title={t.emailsAdmin.dns.checkTitle}
        description={interpolate(t.emailsAdmin.dns.checkDesc, { domain: activeDomain })}
        icon={"shield-check"}
        density="split"
        action={
          <button
            onClick={runScan}
            disabled={scanning || !activeDomain}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-muted text-foreground hover:bg-muted/80 border border-border transition-colors disabled:opacity-50"
          >
            <UiIcon name="refresh" className={`size-3 ${scanning ? "animate-spin" : ""}`} />
            {scan ? t.emailsAdmin.dns.rescan : t.emailsAdmin.dns.verify}
          </button>
        }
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
        ) : scan === null ? (
          <div className="px-5 py-10 text-center">
            <p className="text-sm text-muted-foreground">
              {t.emailsAdmin.dns.runLookupBefore}
              <span className="font-medium text-foreground">{activeDomain}</span>
              {t.emailsAdmin.dns.runLookupAfter}
            </p>
          </div>
        ) : scan.checks.length === 0 ? (
          <div className="px-5 py-10 text-center">
            <UiIcon name="globe"
              className="size-7 text-muted-foreground/60 mx-auto mb-3"
            />
            <p className="text-sm text-muted-foreground">
              {interpolate(t.emailsAdmin.dns.noRecordsVerify, { domain: activeDomain })}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border/40">
            {scan.checks.map((c) => (
              <DnsCheckRow key={c.key} check={c} />
            ))}
          </div>
        )}
      </SectionCard>
      </>}
    </div>
  );
}

function HostedDomainDns({ domain, serverId, records, mailProvider, hasMailbox, domains }: {
  hasMailbox: boolean;
  domains: ReturnType<typeof useSenderDomains>;
  domain: string;
  serverId: string;
  records: ReturnType<typeof useScopedResource<DnsRecords | null>>;
  mailProvider: Pick<ComponentProps<typeof DnsSetup>, "plan" | "apply" | "reloadKey">;
}) {
  const sendingApi = useSendingApi();
  const { t } = useI18n();
  const mail = t.emails.cloudClient;
  const identity = domains.data?.find(item => item.domain === domain);
  const sender = useSenderDomain(identity?.id);
  const scan = useScopedResource(useCallback(() => hasMailbox ? mailAdminApi.dns.scan(serverId, domain) : Promise.resolve(null), [serverId, domain, hasMailbox]));
  const verification = useScopedMutation();
  const mx = scan.data?.checks.find(check => check.key === "mx");
  const sending = sender.data;
  const [target, setTarget] = useState<"mailbox" | "sender">("mailbox");
  const [applying, setApplying] = useState(false);
  const trackApplying = useCallback((_: string, pending: boolean) => setApplying(pending), []);
  const hostRows: DisplayDnsRecord[] = records.data ? recordsToList(records.data).map(rec => ({
    ...rec,
    note: rec === records.data?.mx && mx?.message,
  })) : [];
  const senderRows = sending ? senderRecordRows(sending, mail.verification.records) : [];
  const senderProvider = sending && sending.state !== "disabled" && senderRows.length ? senderDnsProvider(sending, sendingApi) : null;
  const provider = senderProvider && (target === "sender" || !hostRows.length) ? senderProvider : hasMailbox ? mailProvider : undefined;
  const busy = scan.refreshing || verification.busy;
  async function verify() {
    scan.refresh();
    if (records.error) records.refresh();
    if (domains.error) domains.refresh();
    if (sender.error) sender.refresh();
    if (identity && !identity.disabled) {
      const checked = await verification.execute(() => sendingApi.verify(identity.id));
      if (checked) sender.update(checked);
    }
  }
  const error = records.error || domains.error || verification.error || sender.error || scan.error;
  return <div className="min-w-0 space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="text-xl font-medium tracking-tight">{t.emailsAdmin.dns.heading}</h2>
        {identity?.ownership === "verified" && <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
          <UiIcon name="check" className="size-3.5 text-success" />{mail.ownershipVerified}
        </p>}
      </div>
      <Button type="button" variant="secondary" size="sm" disabled={applying || busy || domains.loading || scan.loading} onClick={verify}>
        <UiIcon name="refresh" className={busy ? "motion-safe:animate-spin" : ""} />
        {busy ? mail.verification.checking : mail.domainWizard.verifyDns}
      </Button>
    </header>
    {provider && <DnsSetup hostname={domain} layout="methods" {...provider} onApplyingChange={trackApplying}
      providerPicker={senderProvider && hostRows.length > 0 && (
        <CustomSelect className="mb-3 max-w-sm" aria-label={t.emailsAdmin.dns.heading} disabled={applying} value={target} onChange={setTarget}
          options={[
            { value: "mailbox", label: hostRows.map(row => row.type).join(", ") + " · " + domain },
            { value: "sender", label: [...new Set(senderRows.map(row => row.type))].join(", ") + " · " + senderRows[0].name },
          ]} />
      )}>
      {hostRows.length + senderRows.length > 0 && <DnsRecordsPanel domain={domain} records={[...hostRows, ...senderRows]} />}
      {records.loading || domains.loading || sender.loading ? <Skeleton className="h-12 w-full" />
        : !hostRows.length && !senderRows.length && !error && <p className="text-sm text-muted-foreground">{interpolate(t.emailsAdmin.dns.noRecordsFor, { domain })}</p>}
    </DnsSetup>}
    {!provider && (domains.loading || sender.loading ? <SenderDomainDetailSkeleton dns /> : !error &&
      <p className="text-sm text-muted-foreground">{interpolate(t.emailsAdmin.dns.noRecordsFor, { domain })}</p>)}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {sending?.state === "ready" && <StatusPill tone="success">{mail.verification.ready}</StatusPill>}
    {sending?.reason && <p role="status" className="text-sm text-muted-foreground">{sending.reason}</p>}
    {hasMailbox && !domains.loading && !identity && !domains.error && <MailboxSendingButton domain={domain} />}
  </div>;
}

function Header() {
  const { t } = useI18n();
  return (
    <div>
      <h2 className="text-lg font-semibold text-foreground">{t.emailsAdmin.dns.heading}</h2>
      <p className="text-sm text-muted-foreground mt-0.5 max-w-2xl">
        {t.emailsAdmin.dns.description}
      </p>
    </div>
  );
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
