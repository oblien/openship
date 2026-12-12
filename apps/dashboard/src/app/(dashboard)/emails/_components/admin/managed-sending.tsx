"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { isManagedMailId } from "@repo/contracts/managed-mail";
import { mailAdminApi } from "@/lib/api";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { AddDomainButton } from "./add-domain-button";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { useResourceScope, useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSendingApi } from "../mail-sending-context";
import { SendingQuotaCard, useSendingUsage } from "./sending-usage";
import { SendingLimitRow, SendingLimitSkeleton, useSendingLimits } from "./sending-limits";
import { RecipientPacks } from "./recipient-packs";
import { SendingSmtpSettings } from "./mailbox-smtp-passwords";
import { MailApiKeys, MailApiQuickstart } from "./mail-api-keys";
import { SenderDomainVerification } from "./sender-domain-verification";
import { SenderDomainDetailSkeleton } from "./sender-domain-skeleton";
import { Skeleton } from "./_shared/skeleton";
import { MailboxSendingButton, SenderDomainForm, useSenderDomain, useSenderDomains, useSenderHref } from "./sender-domain-form";
import { SendTestMailModal } from "./SendTestMailModal";

interface SendingProps {
  initialDomain?: string;
  serviceId?: string;
  webmailReady?: boolean;
  canAddDomain?: boolean;
  configured?: boolean;
  allowance?: number;
  selectedDomain?: string;
  dnsHref?(domain: string): string;
  onConfigured?(): void;
}

export function ManagedSending(props: SendingProps) {
  const scope = useResourceScope();
  const params = useSearchParams();
  const senderId = params.get("senderId") || undefined;
  const view = params.get("senderView");
  const openSmtp = view === "smtp" && !senderId;
  const list = (view === "list" || openSmtp) && !senderId;
  return <SendingWorkspace key={JSON.stringify([scope, props.serviceId, senderId, list, openSmtp])}
    {...props} senderId={senderId} list={list} openSmtp={openSmtp} />;
}

function SendingWorkspace({ initialDomain, senderId, list, openSmtp, serviceId, webmailReady, canAddDomain = true, configured, allowance, selectedDomain, dnsHref, onConfigured }: SendingProps & { senderId?: string; list: boolean; openSmtp: boolean }) {
  const sendingApi = useSendingApi();
  const senderHref = useSenderHref();
  const router = useRouter();
  const { t } = useI18n();
  const c = t.emails.cloudClient;
  const [testOpen, setTestOpen] = useState(false);
  const [requested, setRequested] = useState(false);
  const enabled = !!configured || requested || !!senderId || list;
  const domains = useSenderDomains(enabled);
  const defaultSender = selectedDomain ? domains.data?.find(item => item.domain === selectedDomain)
    : domains.data?.length === 1 ? domains.data[0] : undefined;
  const selectedId = senderId ?? (list ? undefined : defaultSender?.id);
  const sender = useSenderDomain(selectedId);
  const status = sender.data;
  const notifiedSender = useRef<string | null>(null);
  useEffect(() => {
    if (status && configured === false && notifiedSender.current !== status.id) {
      notifiedSender.current = status.id;
      onConfigured?.();
    }
  }, [status, configured, onConfigured]);
  const keys = useScopedResource(useCallback(() => enabled ? sendingApi.keys() : Promise.resolve(null), [sendingApi, enabled]));
  const mailboxDomain = status?.state === "ready" && webmailReady ? status.domain : undefined;
  const installed = useScopedResource(useCallback(() => serviceId && mailboxDomain
    ? managedMailApi.webmailKey(serviceId, mailboxDomain) : Promise.resolve(null), [serviceId, mailboxDomain]));
  const hostedId = canAddDomain && webmailReady === undefined && status?.state === "ready" ? status.id : undefined;
  const hosted = useScopedResource(useCallback(() => serviceId && hostedId
    ? managedMailApi.hostedSending(serviceId, hostedId) : Promise.resolve(null), [serviceId, hostedId]));
  const installedKey = installed.data?.sending;
  const activeKey = hosted.data?.configured || (!!installedKey?.apiOrigin && keys.data?.data.some(key => key.id === installedKey.keyId && key.domainId === selectedId));
  const nativeDomainId = webmailReady !== undefined && status?.state === "ready" ? status.id : undefined;
  const relay = useScopedResource(useCallback(() => serviceId && nativeDomainId
    ? sendingApi.apiRelay(serviceId, nativeDomainId) : Promise.resolve(null), [sendingApi, serviceId, nativeDomainId]));
  const apiRelayEnabled = !!relay.data?.keyId && keys.data?.data.some(key => key.id === relay.data?.keyId && key.domainId === nativeDomainId);
  const usage = useSendingUsage(enabled);
  const caps = useSendingLimits("domains", enabled, usage.data?.policy.period ?? allowance);
  const { busy, error, execute } = useScopedMutation();

  function refresh() {
    if (!enabled) setRequested(true);
    else {
      domains.refresh(); keys.refresh(); usage.refresh(); caps.refresh();
      if (selectedId) sender.refresh();
      if (hostedId) hosted.refresh();
    }
  }
  const mailboxService = serviceId && isManagedMailId(serviceId) ? serviceId : undefined;
  const inboxes = useScopedResource(useCallback(() => mailboxService && canAddDomain
    ? mailAdminApi.domains.list(mailboxService) : Promise.resolve(null), [mailboxService, canAddDomain]));
  const currentInbox = inboxes.data?.domains.find(row => row.domain === status?.domain);
  const availableInboxes = inboxes.data?.domains.filter(row =>
    row.active && !domains.data?.some(sender => sender.domain === row.domain));
  const addSender = <SenderDomainForm initialDomain={initialDomain} disabled={busy} onConnected={result => {
    if (!configured) onConfigured?.();
    router.push(dnsHref && result.state !== "ready" ? dnsHref(result.domain) : senderHref(result.id), { scroll: false });
  }} />;
  const readError = domains.error || keys.error || usage.error || caps.error;
  return (
    <div className="@container/sending space-y-4">
      {selectedId && <Link href={senderHref()} scroll={false} className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <Icon name="arrow-left" className="size-4 rtl:rotate-180" />{c.senderDomains}
      </Link>}
      <div className="grid grid-cols-1 items-start gap-4 @min-[60rem]/sending:grid-cols-[minmax(0,1.5fr)_minmax(260px,1fr)]">
        <div className="min-w-0 space-y-4">
          <section className="min-w-0 rounded-2xl bg-card p-5 sm:p-6">
            {selectedId ? <>
              {sender.error && <p role="alert" className="mt-4 text-sm text-danger">{sender.error} <Button size="sm" variant="ghost" onClick={sender.refresh}>{t.actions.retry}</Button></p>}
              {sender.loading && <div className="mt-4"><SenderDomainDetailSkeleton /></div>}
              {status && <SenderDomainVerification key={status.id} sender={status} disabled={busy} dnsHref={dnsHref?.(status.domain)}
                limit={<SendingLimitRow kind="domains" identity={status.domain} limits={caps.limits} />}
                onVerified={result => { sender.update(result); domains.refresh(); }}>
                {canAddDomain && <Button size="sm" variant="secondary" disabled={busy || status.state === "disabled" || status.state === "verification_failed"} onClick={() => setTestOpen(true)}>
                  <Icon name="send" />{t.emailsAdmin.test.sendButton}
                </Button>}
                {mailboxService && inboxes.data && !currentInbox && (
                  <AddDomainButton serverId={mailboxService} initialSender={status}
                    onCreated={() => { inboxes.refresh(); sender.refresh(); }} size="sm" variant="secondary" />
                )}
                {canAddDomain && status.state === "ready" && serviceId && (!mailboxService || currentInbox?.active) && (webmailReady === false ? (
                  <Button size="sm" variant="secondary" asChild><Link href={`/deploy/mail?serverId=${encodeURIComponent(serviceId)}`}>{t.emailsAdmin.overview.deployWebmail}</Link></Button>
                ) : (
                  <Button size="sm" variant="secondary" disabled={busy || activeKey || !!hosted.error || (webmailReady ? installed.loading || keys.loading : hosted.loading)} onClick={() => void execute(async () => {
                    await sendingApi.connect(serviceId, status.id);
                    if (webmailReady) installed.refresh();
                    else hosted.refresh();
                    keys.refresh();
                  })}>
                    {activeKey ? c.connected : webmailReady ? c.enableWebmail : c.enableSending}
                  </Button>
                ))}
                {hosted.error && <p role="alert" className="w-full text-sm text-muted-foreground">
                  {hosted.error} <Button size="sm" variant="link" onClick={hosted.refresh}>{t.actions.retry}</Button>
                </p>}
                {nativeDomainId && serviceId && <div className="w-full space-y-2">
                  <Button size="sm" variant="secondary" disabled={busy || relay.loading || !!relay.error || keys.loading} onClick={() => void execute(async () => {
                    if (apiRelayEnabled) await sendingApi.disableApiRelay(serviceId, nativeDomainId);
                    else await sendingApi.enableApiRelay(serviceId, nativeDomainId);
                    relay.refresh(); keys.refresh();
                  })}>{apiRelayEnabled ? c.disableApiRelay : c.enableApiRelay}</Button>
                  <p className="text-xs text-muted-foreground">{c.apiRelayHint}</p>
                  {relay.error && <p role="alert" className="text-sm text-danger">{relay.error} <Button size="sm" variant="ghost" onClick={relay.refresh}>{t.actions.retry}</Button></p>}
                </div>}
              </SenderDomainVerification>}
            </> : enabled && !list && domains.loading ? (
              <div className="space-y-4">
                <div className="flex h-5 items-center"><Skeleton className="h-3 w-24" /></div>
                <SenderDomainDetailSkeleton />
              </div>
            ) : <>
              <div className="flex items-center gap-2.5"><Icon name="globe" className="size-5 text-muted-foreground" /><h2 className="text-lg font-medium">{c.senderDomains}</h2></div>
              {canAddDomain && (mailboxService ? <>
                {inboxes.loading && <Skeleton className="mt-4 h-8 w-48" />}
                {!!availableInboxes?.length && (
                  <ul className="mt-3 divide-y divide-border/60">
                    {availableInboxes.map(row => <li key={row.domain} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <bdi className="text-sm font-medium">{row.domain}</bdi>
                      <MailboxSendingButton domain={row.domain} />
                    </li>)}
                  </ul>
                )}
                {inboxes.data?.domains.length === 0 && <div className="mt-4">
                  <AddDomainButton serverId={mailboxService} onCreated={inboxes.refresh} />
                </div>}
                <details className="mt-4">
                  <DisclosureSummary className="text-sm text-muted-foreground">{c.addSenderOnly}</DisclosureSummary>
                  {addSender}
                </details>
              </> : <>
                <p className="mt-2 text-sm text-muted-foreground">{c.verifySender}</p>
                {addSender}
              </>)}
              {enabled && domains.loading && <div role="status" aria-label={t.emailsAdmin.dns.loading}
                className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 py-2">
                <Skeleton className="h-3 w-40 max-w-full" />
                <SendingLimitSkeleton />
                <Skeleton className="h-3 w-12" />
              </div>}
              {!!domains.data?.length && (
                <ul className="mt-5 divide-y divide-border/60 border-t border-border/60">
                  {domains.data.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <Button asChild variant="link" className="min-w-0 justify-start px-0">
                      <Link href={senderHref(item.id)} scroll={false}><bdi className="truncate">{item.domain}</bdi><Icon name="chevron-right" className="rtl:rotate-180" /></Link>
                    </Button>
                    <SendingLimitRow kind="domains" identity={item.domain} limits={caps.limits} />
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
                      if (window.confirm(interpolate(c.releaseConfirm, { domain: item.domain }))) void execute(async () => {
                        await sendingApi.release(item.id);
                        refresh();
                      });
                    }}>{c.release}</Button>
                  </li>)}
                </ul>
              )}
              {enabled && domains.data?.length === 0 && !canAddDomain && <p className="mt-4 text-sm text-muted-foreground">{c.noSenders}</p>}
            </>}
          </section>
          <SendingSmtpSettings
            initiallyOpen={openSmtp}
            serverId={mailboxService}
            domains={selectedId ? (currentInbox ? [currentInbox.domain] : []) : (inboxes.data?.domains ?? []).map(row => row.domain)}
            loading={!!mailboxService && (inboxes.loading || (!!selectedId && sender.loading))}
            onRetry={inboxes.error ? inboxes.refresh : sender.error ? sender.refresh : undefined}
          />
          <MailApiKeys key={selectedId ?? "list"} domain={status} domainId={selectedId} canCreate={canAddDomain}
            keys={keys.data} loading={enabled && keys.loading} onChanged={keys.refresh}
            refreshAction={(configured !== false || enabled) && (
              <Button variant="ghost" size={enabled ? "icon" : "sm"} title={enabled ? t.actions.refresh : c.viewUsage}
                disabled={busy || (enabled && (keys.loading || keys.refreshing || domains.loading || usage.loading))} onClick={refresh}>
                <Icon name="refresh" /><span className={enabled ? "sr-only" : undefined}>{enabled ? t.actions.refresh : c.viewUsage}</span>
              </Button>
            )} />
        </div>
        <div className="min-w-0 space-y-4">
          <SendingQuotaCard usage={usage.data} allowance={allowance} inactive={!enabled && configured === false}
            loading={enabled && usage.loading} onRetry={usage.error ? usage.refresh : undefined} />
          {(usage.data?.recipientPacks || sendingApi.showUpgrade) && (
            <div className="flex flex-wrap items-center gap-2">
              {usage.data?.recipientPacks && <RecipientPacks pricing={usage.data.recipientPacks} onFunded={usage.refresh} />}
              {sendingApi.showUpgrade && (
                <Button variant="secondary" size="sm" aria-haspopup="dialog" onClick={() => sendingApi.showUpgrade?.(mailboxService ? "inboxPlans" : "plans")}>
                  <Icon name="credit-card" />{mailboxService ? c.moreMailboxesDomains : t.billing.workspaces.changePlan}
                </Button>
              )}
            </div>
          )}
          <MailApiQuickstart domain={status?.state === "ready" ? status.domain : undefined} />
        </div>
      </div>
      {caps.editor}
      {status && testOpen && (
        <SendTestMailModal key={status.id} open onClose={() => setTestOpen(false)} managedDomain={status} onStatus={sender.update}
          onSubmitted={() => { usage.refresh(); caps.refresh(); }} />
      )}
      {inboxes.error && <p role="alert" className="text-sm text-danger">
        {inboxes.error} <Button size="sm" variant="ghost" onClick={inboxes.refresh}>{t.actions.retry}</Button>
      </p>}
      {(error || readError) && <p role="alert" className="rounded-xl bg-danger-bg px-4 py-3 text-sm text-danger">{error || readError}</p>}
      {installed.error && <p role="alert" className="text-sm text-danger">{installed.error} <Button size="sm" variant="ghost" onClick={installed.refresh}>{t.actions.retry}</Button></p>}
    </div>
  );
}
