import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTRPC, useTRPCClient } from "@/providers/query-provider";
import { MailIcon } from "@/components/icons/mail-icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { permissions, type Scope } from "@/lib/agent-setup";
import { Link } from "react-router";

export function AccessFields({
  scopes,
  setScopes,
  allowed,
  days,
  setDays,
}: {
  scopes: Scope[];
  setScopes: (value: Scope[]) => void;
  allowed?: string[];
  days?: number;
  setDays?: (value: number) => void;
}) {
  return (
    <fieldset>
      <legend className="text-sm font-medium">Mailbox permissions</legend>
      <div className="mt-1 divide-y divide-border/60">
        {permissions
          .filter((p) => !allowed || allowed.includes(p.scope))
          .map(({ scope, name, detail, icon }) => (
            <label key={scope} className="flex items-center gap-3 py-3">
              <MailIcon name={icon} className="text-muted-foreground" />
              <span className="min-w-0 flex-1 text-[13px] font-medium">
                {name}
                <span className="mt-0.5 block text-xs font-normal leading-relaxed text-muted-foreground">
                  {detail}
                </span>
              </span>
              <Switch
                aria-label={name}
                checked={scopes.includes(scope)}
                onCheckedChange={(checked) =>
                  setScopes(checked ? [...scopes, scope] : scopes.filter((item) => item !== scope))
                }
              />
            </label>
          ))}
      </div>
      {setDays && (
        <label className="flex items-center justify-between gap-3 border-t border-border/60 pt-3 text-[13px]">
          Access expires in
          <select
            className="cursor-pointer rounded-lg bg-muted px-2.5 py-2 text-[13px]"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {[1, 7, 30, 90].map((d) => (
              <option value={d} key={d}>
                {d} {d === 1 ? "day" : "days"}
              </option>
            ))}
          </select>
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
      <p className="break-all rounded-xl bg-muted/60 px-3 py-2.5 font-mono text-xs" dir="ltr">
        {details.redirect}
      </p>
      <AccessFields
        allowed={details.scopes}
        scopes={scopes}
        setScopes={setSelected}
        days={days}
        setDays={setDays}
      />
      <p className="text-xs leading-relaxed text-muted-foreground">
        Access continues after sign-out. Revoke it anytime in AI & agents.
      </p>
      {error && <p role="alert">Could not complete this request. Reopen it from your agent.</p>}
      <div className="flex justify-end gap-2">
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
