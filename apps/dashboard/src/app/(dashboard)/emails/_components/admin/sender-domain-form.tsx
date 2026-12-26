"use client";

import { useCallback, useState, type FormEvent } from "react";
import type { SendingDomainStatus } from "@repo/contracts/managed-mail";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Drawer } from "@/components/ui/Drawer";
import { Input } from "@/components/ui/input";
import { useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { useSendingApi } from "../mail-sending-context";

export function useSenderDomains(enabled: boolean) {
  const sendingApi = useSendingApi();
  return useScopedResource(useCallback(async () =>
    enabled ? (await sendingApi.domains()).data.filter(domain => !domain.disabled) : [], [sendingApi, enabled]));
}

// The provider can recheck a previously ready domain. Read only the selected
// sender while Sending is visible. DNS verification stays an explicit action.
export function useSenderDomain(id?: string, watch = false) {
  const sendingApi = useSendingApi();
  const resource = useScopedResource(
    useCallback(async () => id ? sendingApi.sender(id) : null, [sendingApi, id]),
    watch && id ? 30_000 : 0,
  );
  const [checked, setChecked] = useState<{ source: SendingDomainStatus; result: SendingDomainStatus }>();
  const update = (result: SendingDomainStatus) => {
    if (resource.data?.id === result.id) setChecked({ source: resource.data, result });
  };
  return { ...resource, data: checked && checked.source === resource.data ? checked.result : resource.data, update };
}

export function useSenderHref() {
  const path = usePathname();
  const params = useSearchParams();
  return (selection?: { id: string } | { domain: string }) => {
    const next = new URLSearchParams(params.toString());
    next.set("tab", "sending");
    next.delete("domain");
    next.delete("senderId");
    next.delete("senderView");
    if (selection && "id" in selection) next.set("senderId", selection.id);
    else if (selection) next.set("domain", selection.domain);
    return path + "?" + next.toString();
  };
}

export function MailboxSendingButton({ domain, senderId }: { domain: string; senderId?: string }) {
  const sendingApi = useSendingApi();
  const { t } = useI18n();
  const router = useRouter();
  const senderHref = useSenderHref();
  const { busy, error, execute } = useScopedMutation();
  async function open() {
    const id = senderId ?? (await execute(() => sendingApi.domain(domain)))?.id;
    if (id) router.push(senderHref({ id }), { scroll: false });
  }
  return (
    <div>
      <Button type="button" size="sm" variant="secondary" onClick={open} disabled={busy}>
        <Icon name={busy ? "spinner" : "send"} className={busy ? "animate-spin" : undefined} />
        {senderId ? t.emails.cloudClient.manageSending : t.emails.cloudClient.setupSending}
      </Button>
      {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    </div>
  );
}

export function SenderDomainForm({ initialDomain = "", disabled, onConnected }: {
  initialDomain?: string;
  disabled?: boolean;
  onConnected(domain: SendingDomainStatus): void;
}) {
  const sendingApi = useSendingApi();
  const { t } = useI18n();
  const [domain, setDomain] = useState(initialDomain);
  const { busy, error, execute } = useScopedMutation();

  async function submit(event: FormEvent) {
    event.preventDefault();
    const name = domain.trim();
    if (disabled || !name) return;
    const result = await execute(() => sendingApi.domain(name));
    if (result) onConnected(result);
  }

  return (
    <form onSubmit={submit} className="mt-4 w-full">
      <div className="flex flex-wrap gap-2">
        <Input name="domain" aria-label={t.emails.cloudClient.senderDomain} variant="filled"
          className="min-w-0 flex-[1_1_12rem]" placeholder="example.com" dir="ltr"
          autoCapitalize="none" spellCheck={false} required disabled={busy || disabled}
          value={domain} onChange={event => setDomain(event.target.value)} />
        <Button type="submit" disabled={busy || disabled || !domain.trim()}>
          <Icon name="plus" />{t.emails.cloudClient.connectSender}
        </Button>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </form>
  );
}

export function SenderDomainDrawer({ onClose, onConnected }: {
  onClose(): void;
  onConnected(domain: SendingDomainStatus): void;
}) {
  const { t } = useI18n();
  const copy = t.emails.cloudClient;
  return (
    <Drawer isOpen onClose={onClose} label={copy.connectSender} closeLabel={t.emailsAdmin.shared.close} width="440px">
      <div className="overflow-y-auto px-6 py-7">
        <h2 className="pe-10 text-lg font-semibold">{copy.connectSender}</h2>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{copy.domainSetupHint}</p>
        <SenderDomainForm onConnected={onConnected} />
      </div>
    </Drawer>
  );
}
