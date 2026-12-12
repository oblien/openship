"use client";

import { useCallback, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { Input } from "@/components/ui/input";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { useResourceScope, useScopedMutation, useScopedResource } from "@/hooks/use-scoped-resource";
import { mailAdminApi } from "@/lib/api";
import { mailboxSmtpApi } from "@/lib/api/managed-mail";
import type { MailboxSmtpSettings } from "@repo/contracts/managed-mail";
import { CredentialValue, MailCopyButton } from "./mail-api-keys";

export function SendingSmtpSettings({ serverId, domains, loading, onRetry, initiallyOpen = false }: {
  initiallyOpen?: boolean;
  serverId?: string;
  domains: string[];
  loading: boolean;
  onRetry?(): void;
}) {
  const { t } = useI18n();
  const [opened, setOpened] = useState(initiallyOpen);
  const [selected, setSelected] = useState("");
  const domain = domains.includes(selected) ? selected : domains[0];

  return (
    <details id="smtp-settings" open={initiallyOpen || undefined} className="min-w-0 scroll-mt-6 rounded-2xl bg-card" onToggle={event => {
      if (event.currentTarget.open) setOpened(true);
    }}>
      <DisclosureSummary className="flex-row-reverse justify-between px-5 py-4 text-base font-medium">
        <span className="flex items-center gap-2"><Icon name="server" className="size-4 text-muted-foreground" />SMTP</span>
      </DisclosureSummary>
      {opened && (
        <div className="space-y-4 px-5 pb-5">
          {onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}>{t.actions.retry}</Button>
            : loading ? <div className="h-9 animate-pulse rounded-lg bg-muted" />
            : serverId && domain ? <>
              {domains.length > 1 && <CustomSelect aria-label={t.emailsAdmin.mailboxes.domainLabel}
                value={domain} options={domains.map(value => ({ label: value, value }))} onChange={setSelected} />}
              <DomainMailboxes key={domain} serverId={serverId} domain={domain} />
            </> : <p className="text-sm text-muted-foreground">{t.emails.smtpPasswords.emptyMailboxes}</p>}
        </div>
      )}
    </details>
  );
}

function DomainMailboxes({ serverId, domain }: { serverId: string; domain: string }) {
  const { t } = useI18n();
  const c = t.emails.smtpPasswords;
  const boxes = useScopedResource(useCallback(() => mailAdminApi.mailboxes.list(serverId, domain), [serverId, domain]));
  const [selected, setSelected] = useState("");
  const options = (boxes.data?.mailboxes ?? []).filter(box => !box.isPlatform).map(box => ({ label: box.username, value: box.username }));
  const email = options.find(option => option.value === selected)?.value ?? options[0]?.value;
  return <div className="space-y-3">
    {options.length > 1 && <CustomSelect aria-label={c.mailbox} value={email} options={options} onChange={setSelected} />}
    {options.length === 1 && <p className="text-sm"><bdi>{email}</bdi></p>}
    {boxes.error && <p role="alert">{boxes.error} <Button size="sm" variant="ghost" onClick={boxes.refresh}>{t.actions.retry}</Button></p>}
    {boxes.loading && <div className="h-9 animate-pulse rounded-lg bg-muted" />}
    {boxes.data && !options.length && <p className="text-sm text-muted-foreground">{c.emptyMailboxes}</p>}
    {email && <MailboxSmtpSettingsPanel serverId={serverId} email={email} />}
  </div>;
}

export function MailboxSmtpSettingsPanel(props: { serverId: string; email: string }) {
  const scope = useResourceScope();
  return <PasswordControls key={JSON.stringify([scope, props.serverId, props.email])} {...props} />;
}

function PasswordControls({ serverId, email }: { serverId: string; email: string }) {
  const { t } = useI18n();
  const c = t.emails.smtpPasswords;
  const list = useScopedResource(useCallback(() => mailboxSmtpApi.list(serverId, email), [serverId, email]));
  const { busy, execute, error } = useScopedMutation();
  const [label, setLabel] = useState<string | null>(null);
  const [issued, setIssued] = useState<Awaited<ReturnType<typeof mailboxSmtpApi.generate>> | null>(null);
  const unavailable = list.data?.unavailable;
  const settings = unavailable === "mail-server" ? list.data?.mailboxLogin
    : unavailable ? undefined : issued?.settings ?? list.data?.settings;
  return <div className="space-y-4 text-sm">
    {settings && <SmtpConnectionSettings settings={settings} />}
    {unavailable && <p className="text-muted-foreground">{c[unavailable]}</p>}
    {issued ? <div className="space-y-3 rounded-xl bg-muted/40 p-4">
      <p role="status">{c.saveOnce}</p>
      <CredentialValue label={c.password} value={issued.secret} showCopyLabel />
      <Button size="sm" onClick={() => setIssued(null)}>{t.settings.common.done}</Button>
    </div> : list.data && !unavailable && (label === null ?
      <Button variant="secondary" size="sm" onClick={() => setLabel("")}>{c.generate}</Button> :
      <form className="flex flex-wrap items-end gap-2" onSubmit={async event => {
        event.preventDefault();
        const result = await execute(() => mailboxSmtpApi.generate(serverId, email, label.trim()));
        if (result) { setIssued(result); setLabel(null); list.refresh(); }
      }}>
        <label className="grid gap-1">{c.label}<Input autoFocus required maxLength={100} placeholder={c.example}
          value={label} onChange={event => setLabel(event.target.value)} /></label>
        <Button size="sm" disabled={busy || !label.trim()}>{c.generate}</Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setLabel(null)}>{t.settings.common.cancel}</Button>
      </form>)}
    {!!list.data?.passwords.length && <section className="border-t border-border/60 pt-3">
      <h3 className="font-medium">{c.title}</h3>
      <ul className="divide-y divide-border">
        {list.data.passwords.map(key => <li key={key.id} className="flex items-center justify-between gap-4 py-2">
          <bdi className="break-all">{key.label}</bdi>
          <Button size="sm" variant="ghost" disabled={busy} onClick={async () => {
            if (!window.confirm(interpolate(c.confirm, { label: key.label, email }))) return;
            if (await execute(() => mailboxSmtpApi.revoke(serverId, email, key.id))) { setIssued(null); list.refresh(); }
          }}>{t.settings.tokens.revoke}</Button>
        </li>)}
      </ul>
    </section>}
    {(list.error || error) && <p role="alert" className="text-danger">{error || list.error} {list.error &&
      <Button variant="ghost" size="sm" onClick={list.refresh}>{t.actions.retry}</Button>}</p>}
    {list.loading && <div className="h-9 animate-pulse rounded-lg bg-muted" />}
  </div>;
}

function SmtpConnectionSettings({ settings }: { settings: MailboxSmtpSettings }) {
  const { t } = useI18n();
  const c = t.emails.smtpPasswords;
  return <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1">
    {[[c.outgoing, settings.host], [t.emailsAdmin.advanced.port, String(settings.port)],
      [t.emailsAdmin.advanced.security, settings.security], [c.username, settings.username], [c.from, settings.from]].map(([label, value]) => (
      <div key={label} className="contents">
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="flex min-w-0 items-center gap-1"><bdi className="select-all break-all">{value}</bdi>
          {(label === c.outgoing || label === c.username) && <MailCopyButton value={value} label={t.settings.common.copy + " · " + label} />}
        </dd>
      </div>
    ))}
  </dl>;
}
