"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { isManagedMailId, type SendingDomainStatus } from "@repo/contracts/managed-mail";
import { mailAdminApi } from "@/lib/api";
import { DomainPicker } from "./_shared/domain-picker";
import { RowActionsMenu } from "./_shared/data-table";
import { AddDomainButton } from "./add-domain-button";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { useResourceScope, useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSendingApi } from "../mail-sending-context";
import { SendingActivity, SendingQuotaCard, useSendingQueue, useSendingUsage } from "./sending-usage";
import { SendingLimitRow, useSendingLimits } from "./sending-limits";
import { RecipientPacks } from "./recipient-packs";
import { SendingSmtpSettings } from "./mailbox-smtp-passwords";
import { MailApiKeys } from "./mail-api-keys";
import { MailApiQuickstart } from "./mail-api-quickstart";
import { SenderDomainVerification } from "./sender-domain-verification";
import { SenderDomainDetailSkeleton } from "./sender-domain-skeleton";
import { MailboxSendingButton, SenderDomainDrawer, SenderDomainForm, useSenderDomain, useSenderDomains, useSenderHref } from "./sender-domain-form";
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
  return <SendingWorkspace key={JSON.stringify([scope, props.serviceId, senderId, openSmtp])}
    {...props} selectedDomain={params.get("domain") || props.selectedDomain} senderId={senderId} openSmtp={openSmtp} />;
}

function SendingWorkspace({ initialDomain, senderId, openSmtp, serviceId, webmailReady, canAddDomain = true, configured, allowance, selectedDomain, dnsHref, onConfigured }: SendingProps & { senderId?: string; openSmtp: boolean }) {
  const sendingApi = useSendingApi();
  const canManageBilling = sendingApi.canManageMailBilling !== false;
  const senderHref = useSenderHref();
  const router = useRouter();
  const { t } = useI18n();
  const c = t.emails.cloudClient;
  const [testing, setTesting] = useState<SendingDomainStatus>();
  const [adding, setAdding] = useState(false);
  const [requested, setRequested] = useState(false);
  const enabled = !!configured || requested || !!senderId || openSmtp;
  const domains = useSenderDomains(enabled);
  const mailboxService = serviceId && isManagedMailId(serviceId) ? serviceId : undefined;
  const inboxes = useScopedResource(useCallback(() => mailboxService && canAddDomain
    ? mailAdminApi.domains.list(mailboxService) : Promise.resolve(null), [mailboxService, canAddDomain]));
  const inboxNames = inboxes.data?.domains.filter(row => row.active).map(row => row.domain) ?? [];
  const names = [...new Set([...(domains.data ?? []).map(row => row.domain), ...inboxNames])];
  // Explicit sender links take precedence. Protocol settings should open a
  // mailbox even when the first sending domain has no inbox.
  const preferred = selectedDomain && names.includes(selectedDomain) ? selectedDomain : undefined;
  const selected = openSmtp ? (preferred && inboxNames.includes(preferred) ? preferred : inboxNames[0]) : preferred ?? names[0];
  const selectedId = senderId ?? domains.data?.find(row => row.domain === selected)?.id;
  // The hosted test modal owns the live check while open. Resume here on close.
  const testDomain = testing?.id === selectedId ? testing : undefined;
  const sender = useSenderDomain(testDomain ? undefined : selectedId, true);
  const status = testDomain ?? (sender.error ? null : sender.data);
  const activeDomain = senderId ? status?.domain ?? domains.data?.find(row => row.id === senderId)?.domain : selected;
  const currentInbox = inboxes.data?.domains.find(row => row.domain === activeDomain);
  const notifiedSender = useRef<string | null>(null);
  useEffect(() => {
    if (status && configured === false && notifiedSender.current !== status.id) {
      notifiedSender.current = status.id;
      onConfigured?.();
    }
  }, [status, configured, onConfigured]);
  const keys = useScopedResource(useCallback(() => enabled ? sendingApi.keys() : Promise.resolve(null), [sendingApi, enabled]));
  const mailboxDomain = canManageBilling && status?.state === "ready" && webmailReady ? status.domain : undefined;
  const installed = useScopedResource(useCallback(() => serviceId && mailboxDomain
    ? managedMailApi.webmailKey(serviceId, mailboxDomain) : Promise.resolve(null), [serviceId, mailboxDomain]));
  const hostedId = canManageBilling && canAddDomain && webmailReady === undefined && status?.state === "ready" ? status.id : undefined;
  const hosted = useScopedResource(useCallback(() => serviceId && hostedId
    ? managedMailApi.hostedSending(serviceId, hostedId) : Promise.resolve(null), [serviceId, hostedId]));
  const installedKey = installed.data?.sending;
  const activeKey = hosted.data?.configured || (!!installedKey?.apiOrigin && keys.data?.data.some(key => key.id === installedKey.keyId && key.domainId === selectedId));
  const nativeDomainId = canManageBilling && webmailReady !== undefined && status?.state === "ready" ? status.id : undefined;
  const relay = useScopedResource(useCallback(() => serviceId && nativeDomainId
    ? sendingApi.apiRelay(serviceId, nativeDomainId) : Promise.resolve(null), [sendingApi, serviceId, nativeDomainId]));
  const apiRelayEnabled = !!relay.data?.keyId && keys.data?.data.some(key => key.id === relay.data?.keyId && key.domainId === nativeDomainId);
  const usage = useSendingUsage(enabled, true);
  const queue = useSendingQueue(enabled);
  const caps = useSendingLimits("domains", enabled, usage.data?.policy.period ?? allowance);
  const { busy, error, execute } = useScopedMutation();

  function refresh() {
    if (!enabled) setRequested(true);
    else {
      domains.refresh(); keys.refresh(); usage.refresh(); queue.refresh(); caps.refresh();
      if (selectedId) sender.refresh();
      if (hostedId) hosted.refresh();
    }
  }
  const loading = (enabled && domains.loading) || (!!mailboxService && inboxes.loading);
  async function release(domain: SendingDomainStatus) {
    if (!window.confirm(interpolate(c.releaseConfirm, { domain: domain.domain }))) return;
    const released = await execute(async () => {
      await sendingApi.release(domain.id);
      return true;
    });
    if (released) {
      domains.refresh();
      keys.refresh();
      caps.refresh();
      router.replace(senderHref(), { scroll: false });
    }
  }
  function connected(result: SendingDomainStatus) {
    setAdding(false);
    if (!configured) onConfigured?.();
    domains.refresh();
    router.push(dnsHref && result.state !== "ready" ? dnsHref(result.domain) : senderHref({ id: result.id }), { scroll: false });
  }
  const picker = activeDomain && <DomainPicker heading label={c.senderDomain} value={activeDomain}
    domains={names.includes(activeDomain) ? names : [activeDomain, ...names]}
    loading={loading} loadingLabel={t.emailsAdmin.dns.loading} disabled={busy}
    onChange={domain => {
      setTesting(undefined);
      router.replace(senderHref({ domain }), { scroll: false });
    }} />;
  const addDomain = canAddDomain && (mailboxService
    ? <AddDomainButton serverId={mailboxService} onCreated={inboxes.refresh} size="sm" variant={activeDomain ? "ghost" : "secondary"} />
    : <Button size="sm" variant="ghost" onClick={() => setAdding(true)}><Icon name="plus" />{c.connectSender}</Button>);
  const readError = domains.error || keys.error || usage.error || caps.error;
  return (
    <div className="@container/sending space-y-4">
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 @min-[54rem]/sending:grid-cols-[minmax(0,1fr)_minmax(20rem,36%)]">
        <div className="contents @min-[54rem]/sending:order-last @min-[54rem]/sending:block @min-[54rem]/sending:min-w-0 @min-[54rem]/sending:space-y-4">
          <section aria-label={c.senderDomain} className="min-w-0 rounded-2xl bg-card p-5">
            {selectedId ? <>
              {sender.error && !status && picker}
              {sender.error && <p role="alert" className="mt-4 text-sm text-danger">{sender.error} <Button size="sm" variant="ghost" onClick={sender.refresh}>{t.actions.retry}</Button></p>}
              {!status && sender.loading && <div className="mt-4"><SenderDomainDetailSkeleton /></div>}
              {status && <SenderDomainVerification key={status.id} sender={status} disabled={busy} dnsHref={dnsHref?.(status.domain)}
                picker={picker} addDomain={addDomain}
                limit={<div className="flex items-center justify-between gap-2">
                  <SendingLimitRow label={c.domainLimit} kind="domains" identity={status.domain} limits={caps.limits} />
                  {(canManageBilling || (mailboxService && canAddDomain)) && <RowActionsMenu label={interpolate(t.emailsAdmin.shared.rowActions, { name: status.domain })} actions={[
                    ...(mailboxService && canAddDomain ? [{ id: "add", label: c.addSenderOnly,
                      icon: <Icon name="plus" className="size-4" />, onClick: () => setAdding(true) }] : []),
                    ...(canManageBilling ? [{ id: "release", label: c.release, variant: "danger" as const, disabled: busy,
                      icon: <Icon name="trash" className="size-4" />,
                      onClick: () => void release(status) }] : []),
                  ]} />}
                </div>}
                onVerified={result => { sender.update(result); domains.refresh(); }}>
                {canManageBilling && canAddDomain && <Button disabled={busy || status.state === "disabled" || status.state === "verification_failed"} onClick={() => setTesting(status)}>
                  <Icon name="send" />{t.emailsAdmin.test.sendButton}
                </Button>}
                {mailboxService && inboxes.data && !currentInbox && (
                  <AddDomainButton serverId={mailboxService} initialSender={status}
                    onCreated={() => { inboxes.refresh(); sender.refresh(); }} size="sm" variant="secondary" />
                )}
                {canManageBilling && canAddDomain && status.state === "ready" && serviceId && (!mailboxService || currentInbox?.active) && (webmailReady === false ? (
                  <Button size="sm" variant="secondary" asChild><Link href={`/deploy/mail?serverId=${encodeURIComponent(serviceId)}`}>{t.emailsAdmin.overview.deployWebmail}</Link></Button>
                ) : (
                  <Button variant="secondary" disabled={busy || activeKey || !!hosted.error || (webmailReady ? installed.loading || keys.loading : hosted.loading)} onClick={() => void execute(async () => {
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
                  <Button variant="secondary" disabled={busy || relay.loading || !!relay.error || keys.loading} onClick={() => void execute(async () => {
                    if (apiRelayEnabled) await sendingApi.disableApiRelay(serviceId, nativeDomainId);
                    else await sendingApi.enableApiRelay(serviceId, nativeDomainId);
                    relay.refresh(); keys.refresh();
                  })}>{apiRelayEnabled ? c.disableApiRelay : c.enableApiRelay}</Button>
                  <p className="text-sm leading-relaxed text-muted-foreground">{c.apiRelayHint}</p>
                  {relay.error && <p role="alert" className="text-sm text-danger">{relay.error} <Button size="sm" variant="ghost" onClick={relay.refresh}>{t.actions.retry}</Button></p>}
                </div>}
              </SenderDomainVerification>}
            </> : loading ? <SenderDomainDetailSkeleton /> : currentInbox ? (
              <div className="space-y-4">
                {picker}
                <div className="flex flex-wrap gap-2">
                  <MailboxSendingButton key={currentInbox.domain} domain={currentInbox.domain} />
                  {addDomain}
                </div>
              </div>
            ) : <>
              <h2 className="flex items-center gap-2 text-base font-medium">
                <Icon name="globe" className="size-4 text-muted-foreground" />{c.connectYourDomain}
              </h2>
              {canAddDomain && (mailboxService ? <div className="mt-4">{addDomain}</div> : <>
                <p className="mt-2 text-sm text-muted-foreground">{c.verifySender}</p>
                <SenderDomainForm initialDomain={initialDomain} disabled={busy} onConnected={connected} />
              </>)}
              {!canAddDomain && <p className="mt-4 text-sm text-muted-foreground">{c.noSenders}</p>}
            </>}
          </section>
          {adding && <SenderDomainDrawer onClose={() => setAdding(false)} onConnected={connected} />}
          <div className="order-last min-w-0 space-y-4">
            <SendingQuotaCard usage={usage.data} allowance={allowance} inactive={!enabled && configured === false}
              loading={enabled && usage.loading} onRetry={usage.error ? usage.refresh : undefined}>
              {(usage.data?.recipientPacks || sendingApi.showUpgrade) && (
                <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-4 [&>button]:grow">
                  {usage.data?.recipientPacks && <RecipientPacks pricing={usage.data.recipientPacks} onFunded={usage.refresh} />}
                  {sendingApi.showUpgrade && (
                    <Button variant="secondary" aria-haspopup="dialog" onClick={() => sendingApi.showUpgrade?.(mailboxService ? "inboxPlans" : "plans")}>
                      <Icon name="credit-card" />{mailboxService ? c.moreMailboxesDomains : t.billing.workspaces.changePlan}
                    </Button>
                  )}
                </div>
              )}
            </SendingQuotaCard>
            {enabled && <SendingActivity queue={queue} usage={usage.data} loading={usage.loading} />}
          </div>
        </div>
        <div className="min-w-0 space-y-4">
          <MailApiKeys key={selectedId ?? activeDomain} domain={status} domainId={selectedId} canCreate={canAddDomain}
            keys={keys.data} loading={loading || (enabled && keys.loading)} onChanged={keys.refresh} onDomainPending={sender.refresh}
            refreshAction={(configured !== false || enabled) && (
              <Button variant="ghost" size={enabled ? "icon" : "sm"} title={enabled ? t.actions.refresh : c.viewUsage}
                disabled={busy || (enabled && (keys.loading || keys.refreshing || domains.loading || usage.loading))} onClick={refresh}>
                <Icon name="refresh" /><span className={enabled ? "sr-only" : undefined}>{enabled ? t.actions.refresh : c.viewUsage}</span>
              </Button>
            )} />
          <MailApiQuickstart domain={status?.state === "ready" ? status.domain : undefined} />
          {canManageBilling && <SendingSmtpSettings
            initiallyOpen={openSmtp}
            serverId={mailboxService}
            domain={currentInbox?.domain}
            loading={loading || (!!selectedId && sender.loading)}
            onRetry={inboxes.error ? inboxes.refresh : sender.error ? sender.refresh : undefined}
          />}
        </div>
      </div>
      {caps.editor}
      {testDomain && (
        <SendTestMailModal key={testDomain.id} open onClose={() => setTesting(undefined)} managedDomain={testDomain}
          onSubmitted={() => { usage.refresh(); queue.refresh(); caps.refresh(); }} />
      )}
      {inboxes.error && <p role="alert" className="text-sm text-danger">
        {inboxes.error} <Button size="sm" variant="ghost" onClick={inboxes.refresh}>{t.actions.retry}</Button>
      </p>}
      {(error || readError) && <p role="alert" className="rounded-xl bg-danger-bg px-4 py-3 text-sm text-danger">{error || readError}</p>}
      {installed.error && <p role="alert" className="text-sm text-danger">{installed.error} <Button size="sm" variant="ghost" onClick={installed.refresh}>{t.actions.retry}</Button></p>}
    </div>
  );
}
