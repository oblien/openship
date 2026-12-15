import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@zero/server/trpc";
import { useTRPC } from "@/providers/query-provider";
import { MailIcon } from "@/components/icons/mail-icons";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { getBackendUrl } from "@/lib/backend-url";
import { permissions, secureEndpoint, type Scope } from "@/lib/agent-setup";
import { AccessFields } from "./agent-access";
import { BrowserSetup, ConnectMailAgentDialog, ServerUrl } from "./connect-mail-agent-dialog";

type ConnectionList = inferRouterOutputs<AppRouter>["mailAgents"]["list"];
type Connection = ConnectionList["connections"][number];

function ManageConnection({
  connection,
  mailboxId,
  close,
  refresh,
}: {
  connection: Connection;
  mailboxId: string;
  close: () => void;
  refresh: () => void;
}) {
  const trpc = useTRPC();
  const [revoking, setRevoking] = useState(false);
  const [scopes, setScopes] = useState<Scope[]>(() =>
    permissions.map((p) => p.scope).filter((scope) => connection.scopes.includes(scope)),
  );
  const onSuccess = () => {
    refresh();
    close();
  };
  const revoke = useMutation(trpc.mailAgents.revoke.mutationOptions({ onSuccess }));
  const restrict = useMutation(trpc.mailAgents.restrict.mutationOptions({ onSuccess }));
  const busy = revoke.isPending || restrict.isPending;
  const target = { id: connection.id, mailboxId };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent
        showOverlay
        className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] space-y-5 overflow-y-auto rounded-3xl border-0 [&_button]:rounded-full"
      >
        <DialogTitle className="break-words text-lg font-medium">
          {revoking ? "Revoke access for " + connection.name + "?" : connection.name}
        </DialogTitle>
        <DialogDescription className="text-[13px] leading-relaxed">
          {revoking
            ? "This immediately disconnects the agent and cancels its pending sends. You’ll need to reconnect to restore access."
            : "You can remove permissions here. For more access, connect the agent again."}
        </DialogDescription>
        {!revoking && (
          <AccessFields allowed={connection.scopes} scopes={scopes} setScopes={setScopes} />
        )}
        {!revoking &&
          (["mail:send", "mail:send-direct"] as const).some(
            (scope) => connection.scopes.includes(scope) && !scopes.includes(scope),
          ) && (
            <p className="text-xs text-muted-foreground">
              Pending sends that rely on a removed permission will be cancelled.
            </p>
          )}
        {(revoke.error || restrict.error) && (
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
              disabled={busy || !scopes.length || scopes.length === connection.scopes.length}
              onClick={() => restrict.mutate({ ...target, scopes })}
            >
              Save changes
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
  const [tokenOpen, setTokenOpen] = useState(false);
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
                <Button className="rounded-full px-5" onClick={() => setTokenOpen(true)}>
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
                  {permissions
                    .filter((p) => item.scopes.includes(p.scope))
                    .map((p) => p.name)
                    .join(" · ")}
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
      {tokenOpen && (
        <ConnectMailAgentDialog
          mailboxId={data.mailboxId}
          email={data.email}
          onClose={() => setTokenOpen(false)}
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
