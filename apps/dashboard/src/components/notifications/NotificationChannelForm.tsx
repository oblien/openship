"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { Icon as UiIcon } from "@repo/ui/icons";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { ChannelLogo } from "@/components/ui/ChannelLogo";
import { useI18n } from "@/components/i18n-provider";
import { useToast } from "@/context/ToastContext";
import { systemApi } from "@/lib/api/system";
import { getApiErrorMessage } from "@/lib/api/client";
import {
  notificationsApi,
  type NotificationChannel,
  type ChannelKind,
} from "@/lib/api/notifications";

const DEFAULT_KIND_CHOICES: ChannelKind[] = [
  "email",
  "webhook",
  "slack",
  "discord",
  "msteams",
  "telegram",
  "x",
];

/** Shared by Settings and inline workflow setup; credentials never leave this form. */
export function NotificationChannelForm({
  channel,
  onSaved,
  onCancel,
  onBusyChange,
  onCreated,
}: {
  channel?: NotificationChannel;
  onSaved: (channel: NotificationChannel) => void | Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  onCreated?: (channel: NotificationChannel) => void;
  onCancel: () => void;
}) {
  const { showToast } = useToast();
  const { t } = useI18n();
  const [kind, setKind] = useState<ChannelKind>(channel?.kind ?? "email");
  const [label, setLabel] = useState(channel?.label ?? "");
  const [address, setAddress] = useState(String(channel?.config.address ?? ""));
  const [url, setUrl] = useState(String(channel?.config.url ?? ""));
  const [webhookUrl, setWebhookUrl] = useState("");
  const [botToken, setBotToken] = useState("");
  const [chatId, setChatId] = useState(String(channel?.config.chatId ?? ""));
  const [topicId, setTopicId] = useState(String(channel?.config.messageThreadId ?? ""));
  const [signingSecret, setSigningSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const inFlight = useRef(false);
  const saved = useRef<NotificationChannel | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  // Whether the instance can send email at all (instance SMTP / mail server /
  // env). null = unknown (not yet loaded, or no permission to read). When false
  // we nudge the operator to configure SMTP — email channels won't deliver.
  const [emailDeliverable, setEmailDeliverable] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    systemApi
      .getEmailSettings()
      .then((r) => {
        if (!cancelled) setEmailDeliverable(!!r.deliverable);
      })
      .catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "dashboard/notifications/channel-form");
        if (!cancelled) setEmailDeliverable(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = async () => {
    if (inFlight.current) return;
    if (!label.trim()) {
      showToast(
        t.settings.notifications.form.labelRequired,
        "error",
        t.settings.common.toast.notifications,
      );
      return;
    }
    let config: Record<string, unknown> = {};
    if (kind === "email") config = { address: address.trim() };
    else if (kind === "webhook") config = { url: url.trim() };
    else if (kind === "slack" || kind === "discord" || kind === "msteams")
      config = { webhookUrl: webhookUrl.trim() };
    else if (kind === "telegram") {
      config = { botToken: botToken.trim(), chatId: chatId.trim() };
      if (topicId.trim()) config.messageThreadId = topicId.trim();
    }

    inFlight.current = true;
    setError(null);
    setBusy(true);
    try {
      // Never round-trip the redacted config object. Whitelist editable fields,
      // omit blank secrets, and only send config when the destination changed.
      let changedConfig: Record<string, unknown> | undefined;
      if (channel) {
        if (kind === "email" && address.trim() !== channel.config.address)
          changedConfig = { address: address.trim() };
        else if (kind === "webhook" && url.trim() !== channel.config.url)
          changedConfig = { url: url.trim() };
        else if (["slack", "discord", "msteams"].includes(kind) && webhookUrl.trim()) {
          changedConfig = { webhookUrl: webhookUrl.trim() };
          if (kind === "slack" && typeof channel.config.channelName === "string")
            changedConfig.channelName = channel.config.channelName;
        } else if (
          kind === "telegram" &&
          (botToken.trim() ||
            chatId.trim() !== channel.config.chatId ||
            topicId.trim() !== String(channel.config.messageThreadId ?? ""))
        ) {
          // The server replaces the whole config, so an empty topic clears it.
          changedConfig = { chatId: chatId.trim() };
          if (botToken.trim()) changedConfig.botToken = botToken.trim();
          if (topicId.trim()) changedConfig.messageThreadId = topicId.trim();
        }
      }
      const result = channel
        ? await notificationsApi.updateChannel(channel.id, {
            label: label.trim(),
            ...(changedConfig ? { config: changedConfig } : {}),
          })
        : await notificationsApi.createChannel({ kind, label: label.trim(), config });
      if (!active.current) return;
      saved.current = result.channel;
      // A new X channel is useless until an account is connected: go straight
      // to X's consent screen. The callback lands back on this settings page.
      if (!channel && result.channel.kind === "x") {
        try {
          const { authorizeUrl } = await notificationsApi.authorizeXChannel(result.channel.id);
          window.location.assign(authorizeUrl);
        } catch (err) {
          // The channel exists; close the form so a retry uses "Connect X" on it
          // instead of creating a duplicate.
          if (active.current)
            showToast(getApiErrorMessage(err), "error", t.settings.common.toast.notifications);
          await onSaved(result.channel);
        }
        return;
      }
      onCreated?.(result.channel);
      showToast(
        channel
          ? t.settings.notifications.channels.updated
          : t.settings.notifications.channels.channelAdded,
        "success",
        t.settings.common.toast.notifications,
      );
      if (result?.secret) setSigningSecret(result.secret);
      else await onSaved(result.channel);
    } catch (err) {
      if (active.current) setError(getApiErrorMessage(err));
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  };

  if (signingSecret)
    return (
      <div className="rounded-xl bg-card p-4 space-y-4">
        <label className="block space-y-2 text-sm text-foreground">
          <span>{t.settings.notifications.form.signingSecret}</span>
          <Input
            variant="filled"
            readOnly
            dir="ltr"
            value={signingSecret}
            onFocus={(event) => event.target.select()}
          />
        </label>
        <p className="text-sm text-muted-foreground">{t.settings.notifications.form.secretHint}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(signingSecret);
                if (active.current) setCopied(true);
              } catch {
                // diagnostics-ignore: Clipboard may be unavailable on HTTP; the read-only field supports manual selection.
              }
            }}
          >
            {copied ? t.settings.common.copied : t.settings.common.copy}
          </Button>
          <Button
            type="button"
            onClick={() => {
              setSigningSecret(null);
              if (saved.current) void onSaved(saved.current);
            }}
          >
            {t.settings.common.done}
          </Button>
        </div>
      </div>
    );

  return (
    <div className="rounded-xl bg-card p-4 space-y-4">
      {channel && (
        <p className="text-sm text-muted-foreground">{t.settings.notifications.form.editHint}</p>
      )}
      <label className="block space-y-2 text-sm text-foreground">
        <span>{t.settings.notifications.form.channelType}</span>
        <CustomSelect
          variant="filled"
          triggerClassName="bg-muted/60 hover:bg-muted"
          aria-label={t.settings.notifications.form.channelType}
          options={(channel?.kind === "in_app" ? ["in_app" as const] : DEFAULT_KIND_CHOICES).map(
            (k) => ({
              value: k,
              label: t.settings.notifications.kinds[k],
              icon: <ChannelLogo kind={k} className="size-4" />,
            }),
          )}
          value={kind}
          onChange={setKind}
          disabled={busy || !!channel}
        />
      </label>
      <label className="block space-y-2 text-sm text-foreground">
        <span>{t.settings.notifications.form.labels.name}</span>
        <Input
          variant="filled"
          disabled={busy}
          type="text"
          placeholder={t.settings.notifications.form.labelPlaceholder}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
      </label>

      {kind === "email" && (
        <label className="block space-y-2 text-sm text-foreground">
          <span>{t.settings.notifications.form.labels.address}</span>
          <Input
            variant="filled"
            disabled={busy}
            type="email"
            placeholder={t.settings.notifications.form.emailPlaceholder}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </label>
      )}
      {kind === "email" && emailDeliverable === false && (
        <div className="flex items-start gap-2 rounded-lg bg-warning-bg px-3 py-2 text-xs text-warning">
          <UiIcon name="warning" className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {t.settings.notifications.form.noEmailTransport}{" "}
            <Link
              href="/settings?tab=email"
              className="font-medium underline underline-offset-2 hover:opacity-80"
            >
              {t.settings.notifications.form.setUpSmtp}
            </Link>
          </span>
        </div>
      )}
      {kind === "webhook" && (
        <label className="block space-y-2 text-sm text-foreground">
          <span>{t.settings.notifications.form.labels.url}</span>
          <Input
            variant="filled"
            disabled={busy}
            type="url"
            placeholder={t.settings.notifications.form.webhookPlaceholder}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
      )}
      {kind === "slack" && (
        <label className="block space-y-2 text-sm text-foreground">
          <span>{t.settings.notifications.form.labels.url}</span>
          <Input
            variant="filled"
            disabled={busy}
            type="url"
            placeholder={t.settings.notifications.form.slackPlaceholder}
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
          />
        </label>
      )}
      {kind === "discord" && (
        <label className="block space-y-2 text-sm text-foreground">
          <span>{t.settings.notifications.form.labels.url}</span>
          <Input
            variant="filled"
            disabled={busy}
            type="url"
            placeholder={t.settings.notifications.form.discordPlaceholder}
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
          />
        </label>
      )}
      {kind === "msteams" && (
        <label className="block space-y-2 text-sm text-foreground">
          <span>{t.settings.notifications.form.labels.url}</span>
          <Input
            variant="filled"
            disabled={busy}
            type="url"
            placeholder={t.settings.notifications.form.msteamsPlaceholder}
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
          />
        </label>
      )}
      {/* A bot identity plus a destination chat, optionally narrowed to a forum topic. */}
      {kind === "telegram" && (
        <>
          <label className="block space-y-2 text-sm text-foreground">
            <span>{t.settings.notifications.form.labels.botToken}</span>
            <Input
              variant="filled"
              disabled={busy}
              type="password"
              autoComplete="off"
              placeholder={t.settings.notifications.form.telegramTokenPlaceholder}
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
            />
          </label>
          <label className="block space-y-2 text-sm text-foreground">
            <span>{t.settings.notifications.form.labels.chatId}</span>
            <Input
              variant="filled"
              disabled={busy}
              type="text"
              placeholder={t.settings.notifications.form.telegramChatPlaceholder}
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
            />
          </label>
          <label className="block space-y-2 text-sm text-foreground">
            <span>{t.settings.notifications.form.labels.topicId}</span>
            <Input
              variant="filled"
              disabled={busy}
              type="text"
              inputMode="numeric"
              placeholder={t.settings.notifications.form.telegramTopicPlaceholder}
              value={topicId}
              onChange={(e) => setTopicId(e.target.value)}
            />
          </label>
          <p className="text-xs text-muted-foreground">
            {t.settings.notifications.form.telegramHint}
          </p>
        </>
      )}

      {kind === "x" && (
        <p className="text-xs text-muted-foreground">{t.settings.notifications.form.xHint}</p>
      )}

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="button" onClick={submit} disabled={busy}>
          {busy
            ? t.settings.notifications.form.saving
            : channel
              ? t.settings.common.save
              : t.settings.notifications.form.addChannel}
        </Button>
        <Button type="button" onClick={onCancel} variant="ghost" disabled={busy}>
          {t.settings.common.cancel}
        </Button>
      </div>
    </div>
  );
}
