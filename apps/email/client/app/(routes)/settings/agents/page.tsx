import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { toast } from "sonner";
import { MailIcon } from "@/components/icons/mail-icons";
import { AiProviderIcon } from "@/components/icons/ai-provider-icon";
import { useTRPC } from "@/providers/query-provider";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { AssistantHostingNotice } from "@/components/assistant/assistant-hosting-notice";
import { ConnectAiDialog } from "@/components/settings/connect-ai-dialog";
import { useActiveConnection } from "@/hooks/use-connections";
import { SettingsCard } from "@/components/settings/settings-card";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import type { Scope } from "@/lib/agent-setup";
import { AccessFields, ReviewAgent } from "@/components/settings/agent-access";
import { AgentConnections } from "@/components/settings/agent-connections";

export default function AgentsPage() {
  const { search } = useLocation();
  const account = useActiveConnection();
  if (new URLSearchParams(search).has("client_id"))
    return <ReviewAgent key={search + account.data?.id} query={search} />;
  return (
    <SettingsCard
      title="AI & agents"
      description="Choose who can read, organize and send mail from this mailbox."
    >
      <AgentConnections />
      <AssistantSettings key={account.data?.id} />
    </SettingsCard>
  );
}

function AssistantSettings() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const [aiOpen, setAiOpen] = useState(false);
  const [editing, setEditing] = useState<{ mailboxId: string; scopes: Scope[] }>();
  const assistant = useQuery(trpc.assistant.state.queryOptions());
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: trpc.assistant.pathKey() });
    void cache.invalidateQueries({ queryKey: trpc.outbox.pathKey() });
  };
  const onError = (error: { message: string }) => toast.error(error.message);
  const configure = useMutation(
    trpc.assistant.configure.mutationOptions({
      onError,
      onSuccess: () => {
        setEditing(undefined);
        refresh();
      },
    }),
  );
  const disconnect = useMutation(
    trpc.assistant.disconnect.mutationOptions({ onError, onSuccess: refresh }),
  );
  const connected = assistant.data?.connection;
  const enabled = assistant.data?.enabled;
  if (assistant.isPending) return <Skeleton className="h-28 rounded-xl" />;
  if (assistant.isError)
    return (
      <div role="alert" className="flex items-center justify-between gap-3">
        Could not load your AI connection.
        <Button variant="ghost" size="sm" onClick={() => void assistant.refetch()}>
          Retry
        </Button>
      </div>
    );
  const { mailboxId, scopes } = assistant.data;
  const editAccess = () =>
    setEditing({ mailboxId, scopes: enabled ? scopes : ["mail:read", "mail:draft"] });
  if (assistant.data.placement === "standard")
    return <AssistantHostingNotice {...assistant.data} />;
  return (
    <section aria-labelledby="assistant-heading" className="space-y-4">
      <div className="flex items-center gap-2">
        <MailIcon name="assistant" className="text-iconLight dark:text-iconDark" />
        <h2 id="assistant-heading" className="font-medium">
          Mail assistant
        </h2>
      </div>
      {!assistant.data.configured && !connected ? (
        <AssistantHostingNotice {...assistant.data} />
      ) : (
        <div className="overflow-hidden rounded-3xl bg-muted/50">
          <div className="flex flex-wrap items-center justify-between gap-4 p-4">
            <div className="min-w-0 space-y-1">
              <p className="flex items-center gap-2.5 font-medium">
                {connected && (
                  <AiProviderIcon
                    provider={
                      connected.customProvider
                        ? "custom"
                        : connected.agent === "claude-code"
                          ? "anthropic"
                          : "openai"
                    }
                  />
                )}
                {connected?.name ??
                  (enabled ? "Connected assistant" : "A little help with your mail")}
              </p>
              <p className="text-muted-foreground max-w-sm text-[13px] leading-relaxed">
                {connected || enabled
                  ? enabled
                    ? "Ready to chat and write with AI."
                    : "Paused. Your AI connection is saved."
                  : "Search your inbox, draft replies or send mail with your permission."}
              </p>
              {connected?.model && (
                <p className="text-muted-foreground max-w-xs truncate text-xs">
                  {connected.model.replace(/^openship-mail\//, "")}
                </p>
              )}
            </div>
            {connected || enabled ? (
              <div className="flex items-center gap-2">
                <Switch
                  aria-label="Enable mail assistant"
                  checked={!!enabled}
                  disabled={configure.isPending || disconnect.isPending}
                  onCheckedChange={(value) =>
                    value ? editAccess() : configure.mutate({ enabled: false, mailboxId, scopes })
                  }
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disconnect.isPending}
                  onClick={() => disconnect.mutate()}
                >
                  {disconnect.isPending ? "Disconnecting…" : "Disconnect"}
                </Button>
              </div>
            ) : (
              <Button size="sm" onClick={() => setAiOpen(true)}>
                Connect AI
              </Button>
            )}
          </div>
          {enabled && (
            <div className="flex flex-wrap items-center justify-between gap-3 bg-foreground/[0.03] px-4 py-3">
              <div className="space-y-1">
                <p className="text-[13px] font-medium">Mailbox permissions</p>
                <p className="text-muted-foreground text-xs">
                  {scopes.includes("mail:send-direct")
                    ? "Can send without approval"
                    : scopes.includes("mail:send")
                      ? "You approve each send in Scheduled"
                      : "Sending is off"}
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                className="rounded-full"
                disabled={configure.isPending}
                onClick={editAccess}
              >
                <MailIcon name="shield-check" /> Manage access
              </Button>
            </div>
          )}
        </div>
      )}
      {assistant.data?.configured && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Uses your AI account. Mail you ask it to read is shared with your provider.
        </p>
      )}
      {assistant.data.configured && aiOpen && (
        <ConnectAiDialog
          mailboxId={mailboxId}
          open={aiOpen}
          onOpenChange={setAiOpen}
          onConnected={refresh}
        />
      )}
      {editing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setEditing(undefined);
          }}
        >
          <DialogContent
            showOverlay
            className="mail-settings max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto rounded-[28px] border-0 p-5 sm:p-6 [&_button]:rounded-full"
          >
            <DialogTitle>Assistant access</DialogTitle>
            <DialogDescription className="mb-4 mt-1 break-words text-[13px]">
              Choose what Assistant can do in {assistant.data.email}.
              {enabled &&
                " Saving replaces its access and cancels its pending sends and proposals."}
            </DialogDescription>
            <AccessFields
              scopes={editing.scopes}
              setScopes={(scopes) => setEditing({ ...editing, scopes })}
            />
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
              <Button
                disabled={
                  configure.isPending ||
                  !editing.scopes.length ||
                  (!!enabled &&
                    scopes.length === editing.scopes.length &&
                    scopes.every((scope) => editing.scopes.includes(scope)))
                }
                onClick={() => configure.mutate({ enabled: true, ...editing })}
              >
                {enabled ? "Save permissions" : "Enable assistant"}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
