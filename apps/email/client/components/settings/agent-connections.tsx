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
        className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] space-y-5 overflow-y-auto rounded-2xl border-0"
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
        {!revoking && connection.scopes.includes("mail:send") && !scopes.includes("mail:send") && (
          <p className="text-xs text-muted-foreground">
            Removing send access cancels this agent’s pending sends.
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
    <section className="space-y-5" aria-labelledby="agents-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="agents-heading" className="flex items-center gap-2.5 font-medium">
          <MailIcon name="mcp" className="size-5" />{" "}
          {active.length ? "Connected agents" : "Connect via MCP"}
        </h2>
        {!!active.length && (
          <Button
            variant="secondary"
            size="sm"
            className="rounded-xl"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {!expanded && <MailIcon name="plus" />}
            {expanded ? "Close setup" : "Add connection"}
          </Button>
        )}
      </div>
      {showSetup && (
        <div className="space-y-5">
          {browser && (
            <div
              className="inline-flex max-w-full rounded-xl bg-muted/60 p-1"
              role="group"
              aria-label="Connection method"
            >
              {["Browser sign-in", "Access token"].map((label, i) => (
                <button
                  key={label}
                  aria-pressed={manual === !!i}
                  className="flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-muted-foreground aria-pressed:bg-panelLight aria-pressed:text-foreground aria-pressed:shadow-sm dark:aria-pressed:bg-panelDark"
                  onClick={() => setManual(!!i)}
                >
                  <MailIcon name={i ? "key" : "globe"} />
                  {label}
                </button>
              ))}
            </div>
          )}
          {secureEndpoint(origin) && (
            <div className="space-y-2">
              <p className="text-[13px] font-medium">Server URL</p>
              <ServerUrl url={origin + "/mcp"} />
            </div>
          )}
          {browser && !manual ? (
            <BrowserSetup url={origin + "/mcp"} />
          ) : (
            <div className="space-y-3.5">
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                {browser
                  ? "Use a token for clients that accept a Bearer token instead of browser sign-in."
                  : "Browser sign-in requires a trusted webmail URL. Use a token for clients that support Bearer authentication."}
              </p>
              {secureEndpoint(origin) ? (
                <>
                  <Button className="rounded-xl" onClick={() => setTokenOpen(true)}>
                    <MailIcon name="key" />
                    Create token
                  </Button>
                </>
              ) : (
                <p role="alert">Open webmail over HTTPS to connect an agent.</p>
              )}
            </div>
          )}
        </div>
      )}
      {!!active.length && (
        <div className="divide-y divide-border/60">
          {active.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-3 py-3.5">
              <div className="min-w-0 space-y-1.5">
                <p className="flex items-center gap-2 font-medium">
                  <span className="truncate">{item.name}</span>
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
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
                className="rounded-xl"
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
