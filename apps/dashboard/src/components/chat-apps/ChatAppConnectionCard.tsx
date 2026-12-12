"use client";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { useState } from "react";
import type { ChatAppView } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { Button } from "@/components/ui/button";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { useScopedMutation } from "@/hooks/use-scoped-resource";
import { chatAppsApi } from "@/lib/api/chat-apps";
import { ChatAppLogo, PROVIDER_NAMES } from "./ChatAppForm";
import { ChatAssistantSettings } from "./ChatAssistantSettings";
import { chatAppGuide } from "./chat-app-guides";
import { ChatCommandMenu } from "./ChatCommandMenu";

export function ChatAppConnectionCard({
  connection: c,
  canManage,
  onEdit,
  onChanged,
}: {
  connection: ChatAppView;
  canManage: boolean;
  onEdit(): void;
  onChanged(): void;
}) {
  const { t } = useI18n();
  const action = useScopedMutation();
  const [copied, setCopied] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const purposeLabels = {
    assistant: t.chatApps.assistant,
    commands: t.chatApps.controlPlane,
    both: t.chatApps.assistantControlPlane,
  };
  const status = !c.enabled
    ? t.chatApps.paused
    : c.transport === "webhook"
      ? t.chatApps.enabled
      : c.receiver?.state === "connected"
        ? t.chatApps.connected
        : c.receiver?.state === "error"
          ? t.chatApps.needsAttention
          : c.receiver?.state === "retrying"
            ? t.chatApps.reconnecting
            : t.chatApps.connecting;
  return (
    <article
      className="rounded-2xl bg-card p-5"
      aria-label={interpolate(t.chatApps.namedConnection, { name: c.name })}
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <ChatAppLogo provider={c.provider} />
          <div>
            <h3 className="text-sm font-medium">{c.name}</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              {purposeLabels[c.purpose]} · <span role="status">{status}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {canManage && (
            <>
              <Button variant="secondary" size="sm" disabled={action.busy} onClick={onEdit}>
                <Icon name="settings" className="size-4" />
                {t.chatApps.settings}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={action.busy}
                onClick={() =>
                  void action.execute(() => chatAppsApi.enable(c, !c.enabled)).then(onChanged)
                }
              >
                {c.enabled ? t.chatApps.pause : t.chatApps.enableBot}
              </Button>
            </>
          )}
          {(canManage || c.linked) && (
            <DropdownMenu
              triggerLabel={interpolate(t.chatApps.namedActions, { name: c.name })}
              disabled={action.busy}
              actions={[
                ...(canManage && c.provider !== "teams"
                  ? [
                      {
                        id: "commands",
                        label: t.chatApps.nativeCommands,
                        icon: <Icon name="terminal" className="size-4" />,
                        onClick: () => setCommandsOpen(true),
                      },
                    ]
                  : []),
                ...(c.linked
                  ? [
                      {
                        id: "unlink",
                        label: t.chatApps.unlinkMyAccount,
                        icon: <Icon name="logout" className="size-4" />,
                        onClick: () =>
                          void action.execute(() => chatAppsApi.unlink(c.id)).then(onChanged),
                      },
                    ]
                  : []),
                ...(canManage
                  ? [
                      {
                        id: "remove",
                        label: t.chatApps.removeConnector,
                        variant: "danger" as const,
                        icon: <Icon name="trash" className="size-4" />,
                        onClick: () => setRemoving(true),
                      },
                    ]
                  : []),
              ]}
            />
          )}
        </div>
      </header>
      {(c.issue || c.receiver?.error) && (
        <p role="status" className="mt-4 text-sm text-warning">
          {c.issue || c.receiver?.error}
        </p>
      )}
      {action.error && (
        <p role="alert" className="mt-4 text-sm text-danger">
          {action.error}
        </p>
      )}
      <div className="mt-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/40 pt-4">
          <div className="flex items-center gap-3">
            <Icon name="user" className="size-5 shrink-0 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium">{t.chatApps.yourAccount}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {c.linked
                  ? t.chatApps.linkedUsesYourApprovedChatPermissions
                  : t.chatApps.sendThisCommandToTheBotToLinkYourAccountAndReviewAccess}
              </p>
            </div>
          </div>
          {!c.linked && (
            <Button
              variant="secondary"
              size="sm"
              aria-label={t.chatApps.copyAccountLinkingCommand}
              onClick={() =>
                void navigator.clipboard.writeText("/openship link").then(() => setCopied(true))
              }
            >
              <code className="text-xs">/openship link</code>
              <Icon name={copied ? "check" : "copy"} className="size-3.5" />
            </Button>
          )}
        </div>
        <ChatAssistantSettings
          connection={c}
          canManage={canManage}
          onChanged={onChanged}
          onConfigure={canManage ? onEdit : undefined}
        />
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <a
          href={chatAppGuide(c.provider)}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-md py-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {interpolate(t.chatApps.namedSetupGuide, { name: PROVIDER_NAMES[c.provider] })}
          <Icon name="arrow-up-right" className="size-3.5" />
        </a>
        {c.transport === "outbound" && (
          <span className="text-muted-foreground">
            {t.chatApps.directConnectionNoPublicURLNeeded}
          </span>
        )}
      </div>
      {c.transport === "webhook" && (
        <details className="mt-3 text-xs">
          <DisclosureSummary className="cursor-pointer text-muted-foreground">
            {t.chatApps.botWebhookURL}
          </DisclosureSummary>
          <div className="mt-2 flex items-center gap-3 rounded-xl bg-background p-3">
            <code className="min-w-0 flex-1 break-all">{c.webhookUrl}</code>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t.chatApps.copyWebhookURL}
              onClick={() => void navigator.clipboard.writeText(c.webhookUrl)}
            >
              <Icon name="copy" className="size-4" />
            </Button>
          </div>
        </details>
      )}
      {removing && (
        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border/40 pt-4">
          <p className="me-auto text-xs text-muted-foreground">
            {t.chatApps.removeThisConnectorAndItsLinkedAccess}
          </p>
          <Button
            variant="ghost"
            size="sm"
            disabled={action.busy}
            onClick={() => setRemoving(false)}
          >
            {t.chatApps.cancel}
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={action.busy}
            onClick={() =>
              void action
                .execute(() => chatAppsApi.remove(c.id))
                .then(() => {
                  setRemoving(false);
                  onChanged();
                })
            }
          >
            {t.chatApps.removeConnector}
          </Button>
        </div>
      )}
      {commandsOpen && (
        <ChatCommandMenu
          connection={c}
          onClose={() => setCommandsOpen(false)}
          onChanged={onChanged}
        />
      )}
    </article>
  );
}
