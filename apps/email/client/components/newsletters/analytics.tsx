import { Check, Clock, CircleSlash, CircleHelp, CircleX, UserMinus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { format, muted, Paging, when, type Campaign } from "./shared";

export type Result = Campaign["recipients"][number]["state"] | "unsubscribed";

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const outcomes = {
  submitted: { label: "Submitted", icon: Check },
  rejected: { label: "Rejected", icon: CircleX },
  skipped: { label: "Skipped", icon: CircleSlash },
  unconfirmed: { label: "Unconfirmed", icon: CircleHelp },
  pending: { label: "Pending", icon: Clock },
  unsubscribed: { label: "Unsubscribed", icon: UserMinus },
};

export function pendingCount(c: Campaign) {
  return c.total - c.submitted - c.skipped - c.rejected - c.unconfirmed;
}

export function Analytics({
  campaign,
  beforeSend,
  result,
  filter,
  offset,
  setOffset,
}: {
  campaign: Campaign;
  beforeSend: boolean;
  result?: Result;
  filter: (value?: Result) => void;
  offset: number;
  setOffset: (n: number) => void;
}) {
  const { total, recipients } = campaign;
  const pending = pendingCount(campaign);
  const label = (key: Result) =>
    key === "pending" && campaign.state === "cancelled" ? "Cancelled" : outcomes[key].label;
  const count = (key: Result) => (key === "pending" ? pending : campaign[key]);
  const groups = (
    ["submitted", "pending", "rejected", "skipped", "unconfirmed", "unsubscribed"] as const
  ).filter((key) => (key !== "unconfirmed" && key !== "pending") || count(key) || result === key);
  return (
    <>
      {!beforeSend && (
        <section aria-label="Campaign analytics" className="mb-8">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-[repeat(auto-fit,minmax(125px,1fr))]">
            {groups.map((key) => {
              const Icon = outcomes[key].icon;
              const n = count(key);
              return (
                <button
                  type="button"
                  key={key}
                  onClick={() => filter(result === key ? undefined : key)}
                  aria-pressed={result === key}
                  disabled={!n && result !== key}
                  className="group rounded-2xl border border-border/60 p-3 text-left transition-colors enabled:hover:bg-foreground/[0.035] aria-pressed:border-foreground/40 aria-pressed:bg-foreground/[0.05] sm:p-4"
                >
                  <span className="flex items-center gap-2 text-xs text-muted-foreground sm:text-[13px]">
                    <Icon className="size-4" aria-hidden="true" />
                    {label(key)}
                  </span>
                  <span className="mt-3 flex flex-wrap items-baseline justify-between gap-1 tabular-nums">
                    <span className="text-2xl font-medium tracking-tight">{format(n)}</span>
                    <span className="text-xs text-muted-foreground">
                      {percent.format(total ? n / total : 0)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
          <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
            Submitted means accepted for processing. Percentages are based on all {format(total)}{" "}
            recipients.
          </p>
        </section>
      )}
      <section aria-label="Recipients">
        <div className="mb-2 flex min-h-8 items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-medium">
            {result ? label(result) : beforeSend ? "Scheduled recipients" : "All recipients"}
            <span className="text-muted-foreground tabular-nums">
              {format(result ? count(result) : total)}
            </span>
          </h3>
          {result && (
            <Button size="xs" variant="ghost" onClick={() => filter()}>
              Clear filter
            </Button>
          )}
        </div>
        <div className="divide-y divide-border/50 border-y border-border/60">
          {recipients.map((r) => {
            const Icon = outcomes[r.state].icon;
            return (
              <div
                key={r.email}
                className="flex flex-wrap items-center gap-3 py-3.5 text-[13px] sm:px-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate" title={r.email}>
                    {r.email}
                  </p>
                  {!!r.unsubscribedAt && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Unsubscribed · {when(r.unsubscribedAt)}
                    </p>
                  )}
                </div>
                {r.receipt && (
                  <span
                    className="hidden max-w-[20%] truncate font-mono text-xs text-muted-foreground lg:block"
                    title={r.receipt}
                  >
                    {r.receipt}
                  </span>
                )}
                {r.at && r.state !== "pending" && (
                  <time
                    dateTime={new Date(r.at).toISOString()}
                    className="hidden w-44 text-right text-xs tabular-nums text-muted-foreground sm:block"
                  >
                    {when(r.at)}
                  </time>
                )}
                <span
                  className={cn(
                    "flex items-center justify-end gap-1.5 text-xs text-muted-foreground sm:w-28",
                    r.state === "rejected" && "text-destructive",
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                  {label(r.state)}
                </span>
              </div>
            );
          })}
          {!recipients.length && <p className={muted + " p-4"}>No recipients on this page.</p>}
        </div>
        <Paging more={campaign.more} offset={offset} onChange={setOffset} />
      </section>
    </>
  );
}
