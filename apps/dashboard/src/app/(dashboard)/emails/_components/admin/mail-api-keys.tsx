"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { SendingDomainStatus } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { useScopedMutation } from "@/hooks/use-scoped-resource";
import { getApiErrorCode } from "@/lib/api/client";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSendingApi } from "../mail-sending-context";
import { DataTable, RowActionsMenu } from "./_shared/data-table";
import { copyText } from "@/lib/clipboard";
import { useHostedModal } from "./_shared/hosted-modal";

type IssuedKey = Awaited<ReturnType<typeof managedMailApi.issueKey>>;
type KeyList = Awaited<ReturnType<typeof managedMailApi.keys>>;

export function MailApiKeys({ domain, domainId, keys, loading, canCreate, onChanged, onDomainPending, refreshAction }: {
  domain?: SendingDomainStatus | null;
  domainId?: string;
  keys: KeyList | null;
  loading: boolean;
  canCreate: boolean;
  onChanged(): void;
  onDomainPending(): void;
  refreshAction: ReactNode;
}) {
  const sendingApi = useSendingApi();
  const { t, locale } = useI18n();
  const c = t.emails.cloudClient;
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const { busy, error, execute } = useScopedMutation(error => {
    if (getApiErrorCode(error) === "MAIL_DOMAIN_PENDING") onDomainPending();
    return false;
  });
  // Relay credentials span the plan and must remain revocable from any domain.
  const visibleKeys = keys?.data.filter(key => key.domainId === domainId || (key.smtp && key.domainId === null));

  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  function date(value?: string | null) {
    return value ? <time dateTime={value}>{dates.format(new Date(value))}</time> : "—";
  }

  async function create() {
    if (!canCreate || domain?.state !== "ready") return;
    const result = await execute(() => sendingApi.issueKey(domain.id));
    if (result) {
      setIssued(result);
      onChanged();
    }
  }

  return (
    <section aria-label={c.sendingKeys} className="min-w-0 rounded-2xl bg-card p-4 sm:p-5">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon name="key" className="size-4 text-muted-foreground" />
          <h2 className="text-base font-medium text-foreground">{c.sendingKeys}</h2>
          {!!visibleKeys?.length && <span className="rounded-md bg-muted px-1.5 text-xs font-medium tabular-nums text-muted-foreground">{visibleKeys.length}</span>}
        </div>
        <div className="flex items-center gap-1">
          {refreshAction}
          {canCreate && domain?.state === "ready" && (
            <Button disabled={busy || !!issued} onClick={create}>
              <Icon name="plus" />{c.createKey}
            </Button>
          )}
        </div>
      </header>
      {loading || visibleKeys?.length ? (
        <DataTable rows={visibleKeys ?? []} loading={loading && !keys} skeletonRows={1} rowKey={key => key.id}
          columns={[
            { key: "key", header: c.apiKey, width: "1fr", cell: key => (
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><Icon name="key" className="size-4" /></span>
                <div className="min-w-0">
                  <code dir="ltr" className="block truncate text-start text-sm font-medium text-foreground" title={key.prefix + "…"}>{key.prefix}…</code>
                  <span className="block truncate text-sm text-muted-foreground" title={key.name}>{key.smtp ? c.smtpRelay : key.legacy ? c.legacyApiKey : domainId ? c.sendOnly : key.name}</span>
                  <span className="mt-1 block text-xs text-muted-foreground @min-[32rem]/table:hidden">{c.lastUsed} · {key.lastUsedAt === null ? c.neverUsed : date(key.lastUsedAt)}</span>
                </div>
              </div>
            ) },
            { key: "created", header: t.support.created, width: "130px", hideBelow: "table-sm", cell: key => date(key.createdAt) },
            { key: "lastUsed", header: c.lastUsed, width: "130px", hideBelow: "table-sm", cell: key =>
              key.lastUsedAt === null ? <span className="text-muted-foreground">{c.neverUsed}</span> : date(key.lastUsedAt) },
          ]}
          rowActions={key => <RowActionsMenu label={interpolate(t.emailsAdmin.shared.rowActions, { name: key.prefix })}
            actions={[{ id: "revoke", label: t.settings.tokens.revoke, variant: "danger", icon: <Icon name="trash" className="size-4" />, disabled: busy,
              onClick: () => void execute(async () => { await sendingApi.revoke(key.id); onChanged(); }),
            }]} />} />
      ) : (
        <div className="flex items-center gap-3 rounded-xl bg-card p-4">
          <Icon name="key" className="size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            {visibleKeys && <p className="text-sm font-medium">{c.noApiKeys}</p>}
            <p className="text-sm text-muted-foreground">{domain?.state === "ready" ? interpolate(c.apiKeyDomainHint, { domain: domain.domain }) : domainId ? c.verifySender : c.apiKeyHint}</p>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
      {issued && <IssuedKeyDialog credential={issued} onClose={() => setIssued(null)} />}
    </section>
  );
}

function IssuedKeyDialog({ credential, onClose }: { credential: IssuedKey; onClose(): void }) {
  const { t } = useI18n();
  const c = t.emails.cloudClient;
  useHostedModal({
    open: true,
    onClose,
    content: () => (
      <section aria-label={c.createdKey} className="space-y-5 p-6">
        <header>
          <h2 className="text-lg font-medium">{c.createdKey}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{c.saveKey}</p>
        </header>
        <CredentialValue label={c.apiKey} value={credential.key} />
        <div className="flex justify-end"><Button onClick={onClose}>{t.settings.common.done}</Button></div>
      </section>
    ),
  });
  return null;
}

export function CredentialValue({ label, value, showCopyLabel }: { label: string; value: string; showCopyLabel?: boolean }) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  const toggle = revealed ? t.emailsAdmin.mailboxes.create.hide : t.emailsAdmin.mailboxes.create.show;
  return (
    <div className="min-w-0">
      <p className="mb-1.5 text-xs font-medium text-muted-foreground">{label}</p>
      <div className="flex items-center gap-1 rounded-xl bg-background px-3 py-1">
        <code dir="ltr" className="min-w-0 flex-1 select-all truncate text-start text-xs">
          {!revealed ? "••••••••••••" : value}
        </code>
        <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0"
          title={toggle} aria-label={toggle + " · " + label} aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>
          <Icon name={revealed ? "eye-off" : "eye"} />
        </Button>
        <MailCopyButton value={value} label={showCopyLabel ? t.settings.common.copy : t.settings.common.copy + " · " + label} showLabel={showCopyLabel} />
      </div>
    </div>
  );
}

export function MailCopyButton({ value, label, showLabel }: { value: string; label: string; showLabel?: boolean }) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<"copied" | "error" | null>(null);
  const message = feedback === "copied" ? t.settings.common.copied : feedback === "error" ? t.settings.accountSecurity.copyFailed : "";
  useEffect(() => {
    if (feedback !== "copied") return;
    const timeout = window.setTimeout(() => setFeedback(null), 2000);
    return () => window.clearTimeout(timeout);
  }, [feedback]);
  async function copy() {
    try {
      await copyText(value);
      setFeedback("copied");
    } catch {
      // diagnostics-ignore: The control reports clipboard failure and the text is selectable.
      setFeedback("error");
    }
  }
  return (
    <div className="flex shrink-0 flex-col items-end">
      <Button type="button" size={showLabel ? "sm" : "icon"} variant={showLabel ? "secondary" : "ghost"} className={showLabel ? "h-9 text-sm" : "size-9"} onClick={copy} aria-label={label} title={message || label}>
        <Icon name={feedback === "copied" ? "check" : "copy"} />{showLabel && (feedback === "copied" ? message : label)}
      </Button>
      <span role="status" className={feedback === "error" ? "max-w-36 text-xs text-danger" : "sr-only"}>{message}</span>
    </div>
  );
}
