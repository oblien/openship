import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTRPC, useTRPCClient } from "@/providers/query-provider";
import { ChevronDown } from "@/components/icons/icons";
import { MailIcon } from "@/components/icons/mail-icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { hasFullMailboxAccess, permissions, type Scope } from "@/lib/agent-setup";
import { Link } from "react-router";

export function AccessFields({
  scopes,
  setScopes,
  requested,
  granted,
  days,
  setDays,
}: {
  scopes: Scope[];
  setScopes: (value: Scope[]) => void;
  requested?: string[];
  granted?: string[];
  days?: number;
  setDays?: (value: number) => void;
}) {
  // OAuth consent is limited to the client's request. In Manage, keep the
  // other actions visible so owners know which ones require a new sign-in.
  const choices = permissions.filter((p) => !requested || requested.includes(p.scope));
  const canSelectAll =
    choices.length === permissions.length && (!granted || hasFullMailboxAccess(granted));
  const full = hasFullMailboxAccess(scopes);
  const groups = [...new Set(choices.map((p) => p.group))];
  function toggle(scope: Scope, checked: boolean) {
    setScopes(
      checked
        ? [...scopes, scope]
        : scopes.filter(
            (item) =>
              item !== scope &&
              !(scope === "mail:read" && item === "mail:attachments") &&
              !(scope === "mail:newsletters" && item.startsWith("mail:newsletter-")),
          ),
    );
  }
  return (
    <fieldset className="min-w-0">
      <legend className="w-full text-sm font-medium">
        <span className="flex flex-wrap items-center justify-between gap-2">
          Mailbox permissions
          {canSelectAll && (
            <button
              type="button"
              className="cursor-pointer rounded-full bg-[#e4ecff] px-3 py-1.5 text-xs text-[#274382] hover:bg-[#d8e3ff] dark:bg-[#353e59] dark:text-[#c0d1ff] dark:hover:bg-[#414c6b]"
              onClick={() => setScopes(full ? [] : choices.map((p) => p.scope))}
            >
              {full ? "Clear all" : "Full access"}
            </button>
          )}
        </span>
      </legend>
      <div className="mt-2.5 space-y-2">
        {groups.map((group) => {
          const items = choices.filter((p) => p.group === group);
          const selected = items.filter((p) => scopes.includes(p.scope));
          return (
            <details
              key={group}
              open={choices.length <= 5 || group === "Sending"}
              className="group rounded-[20px] bg-[#f4f6fb] px-4 dark:bg-[#242529]"
            >
              <summary className="flex cursor-pointer list-none items-center gap-3 py-3 [&::-webkit-details-marker]:hidden">
                <MailIcon name={items[0].icon} className="text-muted-foreground" />
                <span className="min-w-0 flex-1 text-[13px] font-medium">
                  {group}
                  {!full && selected.length > 0 && (
                    <span className="mt-0.5 block text-xs font-normal leading-relaxed text-muted-foreground group-open:hidden">
                      {selected.map((p) => p.name).join(" · ")}
                    </span>
                  )}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {selected.length} / {items.length}
                </span>
                <ChevronDown className="w-3 fill-current text-muted-foreground group-open:rotate-180" />
              </summary>
              <div className="space-y-4 pb-4">
                {items.map(({ scope, name, detail }) => {
                  const reconnect = granted && !granted.includes(scope);
                  const disabled =
                    reconnect ||
                    (scope === "mail:attachments" && !scopes.includes("mail:read")) ||
                    (scope.startsWith("mail:newsletter-") && !scopes.includes("mail:newsletters"));
                  return (
                    <label
                      key={scope}
                      className="flex cursor-pointer items-center gap-3 has-[:disabled]:cursor-default"
                    >
                      <span className="min-w-0 flex-1 text-[13px] font-medium">
                        {name}
                        <span className="mt-0.5 block text-xs font-normal leading-relaxed text-muted-foreground">
                          {reconnect &&
                          (scope === "mail:send-direct" || scope.startsWith("mail:newsletter"))
                            ? `Sign in again from your agent and request ${scope}.`
                            : scope.startsWith("mail:newsletter-") && disabled
                              ? "Enable View campaigns and subscribers first."
                              : detail}
                        </span>
                      </span>
                      <Switch
                        className="data-[state=checked]:bg-[#4569cb] data-[state=unchecked]:bg-foreground/20 dark:data-[state=checked]:bg-[#668af0]"
                        aria-label={name}
                        disabled={disabled}
                        checked={scopes.includes(scope)}
                        onCheckedChange={(checked) => toggle(scope, checked)}
                      />
                    </label>
                  );
                })}
              </div>
            </details>
          );
        })}
      </div>
      {scopes.includes("mail:send-direct") && (
        <p
          role="status"
          className="mt-3 rounded-2xl bg-amber-500/10 px-4 py-3 text-xs leading-relaxed text-amber-900 dark:text-amber-200"
        >
          {full
            ? "Full access lets this agent read mail and attachments, send without approval, permanently delete mail, manage connected notifications and change mailbox settings."
            : "This agent can send as you without review."}
          {" "}Sends count toward your allowance.
          {!full && scopes.includes("mail:send") && " Proposals won’t prevent direct sends."}
        </p>
      )}
      {scopes.includes("mail:newsletter-send") && (
        <p role="status" className="mt-3 rounded-2xl bg-amber-500/10 px-4 py-3 text-xs">
          This agent can send newsletters to entire groups without review. Each recipient counts
          toward your allowance.
        </p>
      )}
      {setDays && (
        <label className="flex items-center justify-between gap-3 pt-4 text-[13px]">
          Access expires in
          <span className="relative">
            <select
              className="cursor-pointer appearance-none rounded-full bg-muted py-2 ps-4 pe-9 text-[13px]"
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {[1, 7, 30, 90].map((d) => (
                <option value={d} key={d}>
                  {d} {d === 1 ? "day" : "days"}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute end-3.5 top-1/2 w-2.5 -translate-y-1/2 fill-current" />
          </span>
        </label>
      )}
    </fieldset>
  );
}

export function ReviewAgent({ query }: { query: string }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const review = useQuery(
    trpc.mailAgents.review.queryOptions(
      { query },
      { gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false },
    ),
  );
  const [selected, setSelected] = useState<Scope[]>();
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const details = review.data;
  const scopes = selected ?? (details?.scopes.includes("mail:read") ? ["mail:read" as const] : []);
  async function decide(approve: boolean) {
    if (busy || !details) return;
    setBusy(true);
    try {
      const destination = await client.mailAgents.authorize.mutate({
        query,
        mailboxId: details.mailboxId,
        scopes: approve ? scopes : null,
        expiresInDays: days,
      });
      window.location.replace(destination);
    } catch {
      setError(true);
      setBusy(false);
    }
  }
  if (review.isPending) return <p role="status">Checking connection…</p>;
  if (review.isError || !details)
    return (
      <div role="alert">
        This connection request is invalid. Start again from your agent.{" "}
        <Link className="underline" to="/settings/agents">
          Back to settings
        </Link>
      </div>
    );
  return (
    <section className="mx-auto max-w-md space-y-5">
      <MailIcon name="mcp" className="size-9" />
      <h1 className="break-words text-xl font-semibold">Connect {details.name}?</h1>
      <p className="break-words text-sm text-muted-foreground">
        Grant access to <strong className="font-medium text-foreground">{details.email}</strong>{" "}
        only. The app provided its own name. Check that you trust its callback before continuing.
      </p>
      <p className="break-all rounded-2xl bg-muted/60 px-3 py-2.5 font-mono text-xs" dir="ltr">
        {details.redirect}
      </p>
      <AccessFields
        requested={details.scopes}
        scopes={scopes}
        setScopes={setSelected}
        days={days}
        setDays={setDays}
      />
      {!details.scopes.includes("mail:send-direct") &&
        !details.scopes.includes("mail:newsletter-send") && (
          <p className="rounded-2xl bg-muted/60 p-3 text-xs leading-relaxed text-muted-foreground">
            This app didn’t request direct sending. To send without approval, request{" "}
            <code>mail:send-direct</code> in your client and reconnect.
          </p>
        )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        Access continues after sign-out. Revoke it anytime in AI & agents.
      </p>
      {error && <p role="alert">Could not complete this request. Reopen it from your agent.</p>}
      <div className="flex justify-end gap-2 [&_button]:rounded-full">
        <Button disabled={busy} variant="ghost" onClick={() => void decide(false)}>
          Deny
        </Button>
        <Button disabled={busy || !scopes.length || error} onClick={() => void decide(true)}>
          Allow access
        </Button>
      </div>
    </section>
  );
}
