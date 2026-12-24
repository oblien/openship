import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@zero/server/trpc";
import { useTRPC, useTRPCClient } from "@/providers/query-provider";
import { MailIcon } from "@/components/icons/mail-icons";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { getBackendUrl } from "@/lib/backend-url";
import { permissions, secureEndpoint, sendingSummary, type Scope } from "@/lib/agent-setup";
import { AccessFields } from "./agent-access";
import { BrowserSetup, ConnectMailAgentDialog, ServerUrl } from "./connect-mail-agent-dialog";

type ConnectionList = inferRouterOutputs<AppRouter>["mailAgents"]["list"];
type Connection = ConnectionList["connections"][number];

function ManageConnection({
  connection,
  mailboxId,
  close,
  refresh,
  onReplaced,
  createToken,
}: {
  connection: Connection;
  mailboxId: string;
  close: () => void;
  refresh: () => void;
  onReplaced: (token: string) => void;
  createToken: () => void;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const [revoking, setRevoking] = useState(false);
  const previousScopes = permissions
    .map((p) => p.scope)
    .filter((scope) => connection.scopes.includes(scope));
  const [scopes, setScopes] = useState<Scope[]>(previousScopes);
  const addsAccess = scopes.some((scope) => !previousScopes.includes(scope));
  const removesAccess = previousScopes.some((scope) => !scopes.includes(scope));
  const secure = secureEndpoint(getBackendUrl());
  const onSuccess = () => {
    refresh();
    close();
  };
  const revoke = useMutation(trpc.mailAgents.revoke.mutationOptions({ onSuccess }));
  const restrict = useMutation(trpc.mailAgents.restrict.mutationOptions({ onSuccess }));
  const target = { id: connection.id, mailboxId };
  const replace = useMutation({
    // Keep the one-time secret out of the React Query mutation cache.
    mutationFn: async () => {
      const { token } = await client.mailAgents.create.mutate({
        mailboxId,
        replace: { id: connection.id, previousScopes },
        scopes,
      });
      onReplaced(token);
    },
    retry: false,
  });
  const busy = revoke.isPending || restrict.isPending || replace.isPending;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent
        showOverlay
        className="mail-settings max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] space-y-4 overflow-y-auto rounded-3xl border-0 p-5 sm:p-6 [&_button]:rounded-full"
      >
        <DialogTitle className="mb-1 break-words text-lg font-medium">
          {revoking ? "Revoke access for " + connection.name + "?" : connection.name}
        </DialogTitle>
        <DialogDescription className="text-[13px] leading-relaxed">
          {revoking
            ? "This disconnects the agent, cancels its pending emails and pauses its newsletters. You’ll need to reconnect to restore access."
            : connection.browser
              ? "To add permissions, sign in again from your MCP client."
              : "Adding permissions replaces your token. The old one stops working immediately."}
          {!revoking && connection.browser && secure && (
            <>
              {" "}
              If your client supports tokens, you can{" "}
              <button
                type="button"
                disabled={busy}
                className="cursor-pointer text-foreground underline underline-offset-2"
                onClick={createToken}
              >
                create a separate token
              </button>
              .
            </>
          )}
        </DialogDescription>
        {!revoking && (
          <AccessFields
            granted={connection.browser ? connection.scopes : undefined}
            scopes={scopes}
            setScopes={setScopes}
          />
        )}
        {!revoking && addsAccess && !secure && (
          <p role="alert" className="text-[13px] leading-relaxed text-destructive">
            Open webmail over HTTPS to replace your token.
          </p>
        )}
        {!revoking &&
          (["mail:send", "mail:send-direct"] as const).some(
            (scope) => connection.scopes.includes(scope) && !scopes.includes(scope),
          ) && (
            <p className="text-xs text-muted-foreground">
              Pending sends that rely on a removed permission will be cancelled.
            </p>
          )}
        {!revoking &&
          connection.scopes.includes("mail:newsletter-send") &&
          !scopes.includes("mail:newsletter-send") && (
            <p className="text-xs text-muted-foreground">
              This connection’s newsletters will pause until you explicitly resume them.
            </p>
          )}
        {(revoke.error || restrict.error || replace.error) && (
          <p role="alert" className="text-sm text-destructive">
            Could not update access. Refresh the page and try again.
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {!revoking && (
            <Button
              className="me-auto text-red-500"
              variant="ghost"
              disabled={busy}
              onClick={() => setRevoking(true)}
            >
              Revoke
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          {revoking ? (
            <Button variant="destructive" disabled={busy} onClick={() => revoke.mutate(target)}>
              Revoke access
            </Button>
          ) : (
            <Button
              disabled={busy || !scopes.length || (addsAccess ? !secure : !removesAccess)}
              onClick={() =>
                addsAccess ? replace.mutate() : restrict.mutate({ ...target, scopes })
              }
            >
              {addsAccess ? "Replace token" : "Save changes"}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Connections({ data }: { data: ConnectionList }) {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const refresh = () => {
    void cache.invalidateQueries({ queryKey: trpc.mailAgents.pathKey() });
    void cache.invalidateQueries({ queryKey: trpc.outbox.pathKey() });
  };
  const location = useLocation();
  const active = data.connections.filter((c) => !c.revokedAt && c.expiresAt > Date.now());
  const [expanded, setExpanded] = useState(false);
  const [tokenDialog, setTokenDialog] = useState<"create" | { token: string; expiresAt: number }>();
  const [editing, setEditing] = useState<string>();
  const selected = active.find((c) => c.id === editing);
  const origin = getBackendUrl();
  const browser = data.issuer === origin && secureEndpoint(origin);
  const [manual, setManual] = useState(false);
  const showSetup = !active.length || expanded;
  useEffect(() => {
    if (location.hash === "#connect") setExpanded(true);
  }, [location.key, location.hash]);
  return (
    <section
      className="space-y-5 rounded-[28px] bg-[#f4f6fb] p-4 @lg:p-6 dark:bg-[#242529]"
      aria-labelledby="agents-heading"
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 id="agents-heading" className="flex items-center gap-3 text-base font-medium">
          <span className="grid size-10 place-items-center rounded-2xl bg-[#dbe5ff] text-[#304980] dark:bg-[#353e59] dark:text-[#c0d1ff]">
            <MailIcon name="mcp" className="size-6" />
          </span>
          {active.length ? "Connected agents" : "Connect via MCP"}
        </h2>
        {!!active.length && (
          <Button
            variant="secondary"
            size="sm"
            className="rounded-full bg-white dark:bg-white/10"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {!expanded && <MailIcon name="plus" />}
            {expanded ? "Close setup" : "Add connection"}
          </Button>
        )}
        {showSetup && browser && (
          <div
            className="flex w-full rounded-full bg-[#e4e8f2] p-1 @xl:w-auto dark:bg-[#191a1e]"
            role="group"
            aria-label="Connection method"
          >
            {["Browser sign-in", "Access token"].map((label, i) => (
              <button
                key={label}
                type="button"
                aria-pressed={manual === !!i}
                className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-1 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-white aria-pressed:text-[#274382] @xs:px-3 @xs:text-[13px] @xl:px-4 dark:aria-pressed:bg-[#c6d7ff] dark:aria-pressed:text-[#1e325e]"
                onClick={() => setManual(!!i)}
              >
                <MailIcon name={i ? "key" : "globe"} className="hidden @xs:block" />
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      {showSetup && (
        <div className="space-y-5">
          {secureEndpoint(origin) && <ServerUrl url={origin + "/mcp"} />}
          {browser && !manual ? (
            <BrowserSetup url={origin + "/mcp"} />
          ) : (
            <div className="space-y-3.5">
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                {browser
                  ? "Create a Bearer token for your agent. Choose its permissions and when it expires."
                  : "Browser sign-in requires a trusted webmail URL. Use a token for clients that support Bearer authentication."}
              </p>
              {secureEndpoint(origin) ? (
                <Button className="rounded-full px-5" onClick={() => setTokenDialog("create")}>
                  <MailIcon name="key" />
                  Create token
                </Button>
              ) : (
                <p role="alert">Open webmail over HTTPS to connect an agent.</p>
              )}
            </div>
          )}
        </div>
      )}
      {!!active.length && (
        <div className="space-y-2.5">
          {active.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-3 rounded-2xl bg-white p-4 dark:bg-black/20"
            >
              <div className="min-w-0 space-y-1.5">
                <p className="flex items-center gap-2 font-medium">
                  <span className="truncate">{item.name}</span>
                  <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-normal text-muted-foreground">
                    {item.browser ? "Browser" : "Token"}
                  </span>
                </p>
                <p className="text-[13px]">
                  {sendingSummary(item.scopes)}
                  {item.scopes.length < permissions.length && (
                    <span className="text-muted-foreground">
                      {" · "}
                      {item.scopes.length} of {permissions.length} permissions
                    </span>
                  )}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {item.lastUsedAt
                    ? "Last used " + new Date(item.lastUsedAt).toLocaleString()
                    : "Never used"}{" "}
                  · Expires {new Date(item.expiresAt).toLocaleDateString()}
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                className="rounded-full bg-[#eef1f9] dark:bg-white/10"
                onClick={() => setEditing(item.id)}
              >
                Manage
              </Button>
            </div>
          ))}
        </div>
      )}
      {tokenDialog && (
        <ConnectMailAgentDialog
          mailboxId={data.mailboxId}
          email={data.email}
          replacement={tokenDialog === "create" ? undefined : tokenDialog}
          onClose={() => setTokenDialog(undefined)}
          onConnected={() => {
            setExpanded(false);
            refresh();
          }}
        />
      )}
      {selected && (
        <ManageConnection
          key={selected.id + selected.scopes.join()}
          connection={selected}
          mailboxId={data.mailboxId}
          close={() => setEditing(undefined)}
          refresh={refresh}
          createToken={() => {
            setEditing(undefined);
            setTokenDialog("create");
          }}
          onReplaced={(token) => {
            setEditing(undefined);
            setTokenDialog({ token, expiresAt: selected.expiresAt });
            refresh();
          }}
        />
      )}
    </section>
  );
}

export function AgentConnections() {
  const trpc = useTRPC();
  const list = useQuery(
    trpc.mailAgents.list.queryOptions(undefined, { refetchOnWindowFocus: true, gcTime: 0 }),
  );
  if (list.isPending) return <Skeleton className="h-48 rounded-xl" />;
  if (list.isError)
    return (
      <div role="alert" className="flex items-center justify-between gap-3">
        Could not load your agents.{" "}
        <Button variant="secondary" size="sm" onClick={() => void list.refetch()}>
          Retry
        </Button>
      </div>
    );
  return <Connections key={list.data.mailboxId} data={list.data} />;
}
