import { useEffect, useState } from "react";
import type { HostingDomainDns, HostingDomains } from "@repo/contracts";
import { safeErrorMessage } from "@repo/core";
import { LogSnapshotTerminal } from "@/components/import-project/LogSnapshotTerminal";
import { TerminalCardShell } from "@/components/terminal/TerminalCardShell";
import { Modal } from "@/components/ui/Modal";
import { Icon } from "@repo/ui/icons";
import { Checkbox } from "@/components/ui/Checkbox";
import { Button } from "@/components/ui/button";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Input } from "@/components/ui/input";
import { SkeletonList } from "@/components/ui/Skeleton";
import DnsRecordCard from "@/components/domains/DnsRecordCard";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { getApiErrorMessage, projectsApi } from "@/lib/api";

export function HostingDomainDnsControls({ id, hostname, onConfigured }: {
  id: string;
  hostname: string;
  onConfigured: () => void;
}) {
  const { t } = useI18n();
  const copy = t.projectSettings.hostingDomains;
  const [info, setInfo] = useState<HostingDomainDns>();
  const [error, setError] = useState("");
  const [proxied, setProxied] = useState(false);
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    setError("");
    projectsApi.hostingDomainDns(id, hostname).then(
      (value) => {
        if (current) setInfo(value);
      },
      (err) => {
        if (current) setError(getApiErrorMessage(err, copy.error));
      },
    );
    return () => {
      current = false;
    };
  }, [id, hostname, retry, copy.error]);

  async function create() {
    setSaving(true);
    setError("");
    try {
      const result = await projectsApi.configureHostingDomainDns(id, hostname, proxied);
      setInfo(result);
      if (result.state === "configured") onConfigured();
    } catch (err) {
      setError(getApiErrorMessage(err, copy.error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      {info && (
        <>
          <DnsRecordCard record={{ type: info.record, host: info.hostname, value: info.target }} />
          <p className="text-muted-foreground">
            {info.provider && <strong>{info.provider} · </strong>}
            {copy[info.state]}
          </p>
          {info.canProxy && (
            <label className="flex items-center gap-2">
              <Checkbox checked={proxied} onCheckedChange={setProxied} />
              {interpolate(copy.proxy, { provider: info.provider ?? "" })}
            </label>
          )}
          {info.dnsUrl && (
            <Button asChild variant="ghost" size="sm">
              <a href={info.dnsUrl} target="_blank" rel="noreferrer">
                {interpolate(copy.manageDns, { provider: info.provider ?? "" })}
                <Icon name="external-link" />
              </a>
            </Button>
          )}
          {info.canCreate && (
            <Button size="sm" disabled={saving} onClick={create}>
              {copy.create}
            </Button>
          )}
          {info.rulesUrl && (
            <Button asChild variant="secondary" size="sm">
              <a href={info.rulesUrl} target="_blank" rel="noreferrer">
                {interpolate(copy.rules, { provider: info.provider ?? "" })}
                <Icon name="external-link" />
              </a>
            </Button>
          )}
        </>
      )}
      {!info && !error && <SkeletonList label={copy.dns} count={1} />}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {(info || error) && (
        <Button variant="ghost" size="sm" disabled={saving} onClick={() => setRetry((n) => n + 1)}>
          <Icon name="refresh" />
          {copy.refresh}
        </Button>
      )}
    </div>
  );
}

export function HostingCertificateFields({
  setup,
  value,
  onChange,
}: {
  setup: NonNullable<HostingDomains["certificateSetup"]>;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const copy = t.projectSettings.hostingDomains;
  return (
    <details className="space-y-2 text-sm">
      <DisclosureSummary className="text-muted-foreground">{copy.certificate}</DisclosureSummary>
      <Input
        aria-label={copy.certificate}
        maxLength={256}
        placeholder="arn:aws:acm:us-east-1:…"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <p className="text-sm text-muted-foreground">{copy.certificateHelp}</p>
      <a
        className="inline-flex items-center gap-1 text-sm hover:underline"
        href={setup.consoleUrl}
        target="_blank"
        rel="noreferrer"
      >
        {copy.certificates}
        <Icon name="external-link" className="size-4" />
      </a>
    </details>
  );
}

export function DomainVerificationProgress({ hostname, verification, retry }: {
  retry: React.ReactNode;
  hostname: string;
  verification: NonNullable<HostingDomains["verification"]>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  const failed = verification.phase === "failed";
  const events = verification.events ?? [];
  const started = events[0]?.at;
  useEffect(() => {
    if (!started || failed) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [started, failed]);
  const elapsed = Math.max(0, Math.floor((now - (started ?? now)) / 1000));
  const detail = failed && verification.detail && safeErrorMessage(verification.detail);
  const logs = [
    ...events.map(event => new Date(event.at).toLocaleTimeString() + "  " + safeErrorMessage(event.message)),
    detail,
  ].filter(Boolean).join("\r\n");
  return (
    <div className="space-y-2 border-t border-border/40 pt-3 text-[13px]">
      {detail && <p role="alert" className="break-words text-warning">{detail}</p>}
      <div className="flex items-center justify-between gap-2">
        {retry ?? (
          <span className="inline-flex items-center gap-2 text-muted-foreground">
            <Icon name="spinner" className="size-3.5 animate-spin" />
            Running in background
            {started && <span className="tabular-nums">{Math.floor(elapsed / 60)}m {elapsed % 60}s</span>}
          </span>
        )}
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>View logs</Button>
      </div>
      {open && (
        <Modal isOpen onClose={() => setOpen(false)} width="780px" maxWidth="94vw">
          <div className="space-y-4 p-5">
            <h3 className="break-all pe-10 font-medium">{hostname}</h3>
            <TerminalCardShell name={t.jobs.logs.title} className="h-[min(360px,55vh)]">
              <LogSnapshotTerminal logs={logs} emptyLabel={t.projectSettings.hostingDomains.verification[verification.phase]} />
            </TerminalCardShell>
          </div>
        </Modal>
      )}
    </div>
  );
}
