import { ChevronRight, Users, UserMinus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { format, muted, Paging, when, type Campaign } from "./shared";

export type Result = Campaign["recipients"][number]["state"] | "unsubscribed";

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const outcomes = {
  submitted: { label: "Submitted", color: "text-emerald-500" },
  rejected: { label: "Rejected", color: "text-rose-500" },
  skipped: { label: "Skipped", color: "text-amber-500" },
  unconfirmed: { label: "Unconfirmed", color: "text-violet-500" },
  pending: { label: "Pending", color: "text-foreground/25" },
  unsubscribed: { label: "Unsubscribed", color: "text-orange-500" },
};

export function pendingCount(c: Campaign) {
  return c.total - c.submitted - c.skipped - c.rejected - c.unconfirmed;
}

export function Analytics({
  campaign,
  result,
  filter,
  offset,
  setOffset,
}: {
  campaign: Campaign;
  result?: Result;
  filter: (value?: Result) => void;
  offset: number;
  setOffset: (n: number) => void;
}) {
  const { total, submitted, unsubscribed, recipients } = campaign;
  const pending = pendingCount(campaign);
  const ratio = total ? submitted / total : 0;
  const label = (key: Result) =>
    key === "pending" && campaign.state === "cancelled" ? "Cancelled" : outcomes[key].label;
  const count = (key: Result) => (key === "pending" ? pending : campaign[key]);
  const toggle = (key: Result) => filter(result === key ? undefined : key);
  const groups = (["submitted", "rejected", "skipped", "unconfirmed", "pending"] as const).filter(
    (key) => key !== "unconfirmed" || count(key) || result === key,
  );
  return (
    <>
      <section aria-label="Campaign analytics" className="grid gap-4 lg:grid-cols-[1.9fr_1fr]">
        <div className="flex flex-col items-center gap-5 rounded-3xl border border-border/60 p-5 sm:flex-row sm:gap-8 sm:p-6">
          <div className="relative grid size-36 shrink-0 place-items-center">
            <svg
              className="absolute inset-0 size-full -rotate-90"
              viewBox="0 0 100 100"
              fill="none"
              stroke="currentColor"
              strokeWidth={7}
              aria-hidden="true"
            >
              {groups.map((key, i) => {
                const start = groups.slice(0, i).reduce((sum, k) => sum + count(k), 0);
                return count(key) ? (
                  <circle
                    key={key}
                    cx={50}
                    cy={50}
                    r={45}
                    className={outcomes[key].color}
                    pathLength={total}
                    strokeDasharray={count(key) + " " + total}
                    strokeDashoffset={-start}
                  />
                ) : null;
              })}
            </svg>
            <div className="text-center">
              <p className="text-2xl font-semibold tabular-nums tracking-tight">
                {percent.format(ratio)}
              </p>
              <p className="text-xs text-muted-foreground">Submitted</p>
            </div>
          </div>
          <div className="w-full min-w-0 space-y-0.5">
            <h3 className="mb-2 flex items-center justify-between px-2 text-sm font-medium">
              <span className="flex items-center gap-2">
                <Users className="size-4 text-muted-foreground" /> Audience
              </span>
              {format(total)}
            </h3>
            {groups.map((key) => (
              <button
                type="button"
                key={key}
                onClick={() => toggle(key)}
                aria-pressed={result === key}
                disabled={!count(key) && result !== key}
                className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] enabled:hover:bg-foreground/5 aria-pressed:bg-foreground/5"
              >
                <span className={cn("size-2 rounded-full bg-current", outcomes[key].color)} />
                {label(key)}
                <span className="ml-auto font-medium tabular-nums">{format(count(key))}</span>
                <ChevronRight
                  className={cn("size-3.5 text-muted-foreground", !count(key) && "invisible")}
                />
              </button>
            ))}
          </div>
        </div>
        <button
          onClick={() => toggle("unsubscribed")}
          disabled={!unsubscribed}
          aria-pressed={result === "unsubscribed"}
          className="flex flex-col items-start justify-center gap-4 rounded-3xl border border-transparent bg-foreground/[0.035] p-6 text-left enabled:hover:border-border aria-pressed:border-foreground/30"
        >
          <span className="flex w-full items-center gap-2 text-sm font-medium">
            <UserMinus className="size-4 text-muted-foreground" />
            Unsubscribes
            {!!unsubscribed && <ChevronRight className="ml-auto size-4 text-muted-foreground" />}
          </span>
          <span className="text-3xl font-semibold tracking-tight">{format(unsubscribed)}</span>
          <span className={muted}>People who left this group using a link in this campaign.</span>
        </button>
      </section>
      <p className={muted + " mt-3"}>
        Submitted means the provider accepted the email for processing. Inbox delivery can happen
        later.
      </p>
      <section className="mt-7">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">
            {result ? label(result) : "All recipients"} · {format(result ? count(result) : total)}
          </h3>
          {result && (
            <Button size="xs" variant="ghost" onClick={() => filter()}>
              Clear filter
            </Button>
          )}
        </div>
        <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60">
          {recipients.map((r) => (
            <div key={r.email} className="flex flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium" title={r.email}>
                  {r.email}
                </p>
                {!!r.unsubscribedAt && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Unsubscribed · {when(r.unsubscribedAt)}
                  </p>
                )}
              </div>
              <span
                className="hidden max-w-[20%] truncate font-mono text-xs text-muted-foreground lg:block"
                title={r.receipt ?? ""}
              >
                {r.receipt}
              </span>
              <span className="hidden w-44 text-right text-xs tabular-nums text-muted-foreground sm:block">
                {r.at && r.state !== "pending" && when(r.at)}
              </span>
              <span className="flex items-center gap-2 text-xs sm:w-28 sm:pl-3">
                <span className={cn("size-1.5 rounded-full bg-current", outcomes[r.state].color)} />
                {label(r.state)}
              </span>
            </div>
          ))}
          {!recipients.length && <p className={muted + " p-4"}>No recipients on this page.</p>}
        </div>
        <Paging more={campaign.more} offset={offset} onChange={setOffset} />
      </section>
    </>
  );
}
