import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTRPC, useTRPCClient } from "@/providers/query-provider";
import { ChevronDown } from "@/components/icons/icons";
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
      <div className="mt-2.5 rounded-[20px] bg-[#f4f6fb] px-4 py-1 dark:bg-[#242529]">
        {permissions
          .filter((p) => !allowed || allowed.includes(p.scope))
          .map(({ scope, name, detail, icon }) => (
            <label key={scope} className="flex cursor-pointer items-center gap-3 py-3">
              <MailIcon
                name={icon}
                className={
                  scopes.includes(scope)
                    ? "text-[#4261a5] dark:text-[#c6d7ff]"
                    : "text-muted-foreground"
                }
              />
              <span className="min-w-0 flex-1 text-[13px] font-medium">
                {name}
                <span className="mt-0.5 block text-xs font-normal leading-relaxed text-muted-foreground">
                  {detail}
                </span>
              </span>
              <Switch
                className="data-[state=checked]:bg-[#4569cb] data-[state=unchecked]:bg-foreground/20 dark:data-[state=checked]:bg-[#668af0]"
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
