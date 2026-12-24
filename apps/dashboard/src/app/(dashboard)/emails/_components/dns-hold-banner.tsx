"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import { useCallback, useState } from "react";
import type { DnsRecords } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { DnsSetup } from "@/components/shared/DnsSetup";
import { recordsToList } from "@/components/shared/DnsRecordsView";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { DnsRecordsPanel } from "./admin/_shared/dns-records-panel";
import { mailboxDnsProvider } from "./inbox-dns-setup";

interface DnsHoldBannerProps {
  serverId: string;
  records: DnsRecords;
  /** Mail domain (e.g. "oblien.com") - used to render Name as `@` / subdomain prefix. */
  domain: string;
  /**
   * Install-flow uses this to render "The install resumes from step N (SSL
   * certificate)". When omitted (e.g. the additional-domain banner), the
   * resume copy is dropped - caller supplies its own `description` instead.
   */
  resumeStep?: number;
  /** Override the default install-step heading. */
  title?: string;
  /** Override the default install-step description block. */
  description?: React.ReactNode;
  acknowledging: boolean;
  onAcknowledge: () => void;
}

export function DnsHoldBanner({
  serverId,
  records,
  domain,
  resumeStep,
  title,
  description,
  acknowledging,
  onAcknowledge,
}: DnsHoldBannerProps) {
  const { t } = useI18n();
  const [applying, setApplying] = useState(false);
  const trackApplying = useCallback((_: string, writing: boolean) => setApplying(writing), []);

  const heading = title ?? t.emails.dns.heading;
  const body =
    description ??
    (resumeStep !== undefined ? (
      <>
        {t.emails.dns.bodyBefore}
        <strong>{t.emails.dns.action}</strong>
        {interpolate(t.emails.dns.bodyAfterResume, { resumeStep: String(resumeStep) })}
      </>
    ) : (
      <>
        {t.emails.dns.bodyBefore}
        <strong>{t.emails.dns.action}</strong>
        {t.emails.dns.bodyAfter}
      </>
    ));

  return (
    <section className="mb-6 min-w-0 space-y-4">
      <header className="flex items-start gap-3 rounded-2xl bg-card p-4">
        <UiIcon name="globe" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0">
          <h2 className="break-words text-base font-semibold">{heading}</h2>
          <p className="mt-1 break-words text-sm text-muted-foreground">{body}</p>
        </div>
      </header>
      <DnsSetup layout="methods" hostname={domain} {...mailboxDnsProvider(serverId, domain)}
        onApplyingChange={trackApplying}>
        <DnsRecordsPanel records={recordsToList(records)} domain={domain} zone={domain} />
      </DnsSetup>
      <div className="flex justify-end">
        <Button type="button" onClick={onAcknowledge} disabled={applying || acknowledging}
          className="h-auto min-h-10 whitespace-normal">
          {acknowledging && <UiIcon name="spinner" className="motion-safe:animate-spin" />}
          {t.emails.dns.action}
        </Button>
      </div>
    </section>
  );
}
