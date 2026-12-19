import { Gauge } from "@/components/ui/gauge";
import { cn } from "@/lib/utils";
import { format, type Campaign, type Overview } from "./shared";

type Counts = Pick<Campaign, "total" | "submitted" | "skipped" | "rejected" | "unconfirmed">;

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

export function percentage(n: number, total: number) {
  const ratio = total ? n / total : 0;
  // Reserve 0% and 100% for exact boundaries, even on large lists.
  if (ratio > 0 && ratio < 0.001) return "<" + percent.format(0.001);
  if (ratio > 0.999 && ratio < 1) return ">" + percent.format(0.999);
  return percent.format(ratio);
}

// Unsubscribes are already included in submission outcomes. Only unresolved
// recipients remain on the queue, including a handoff waiting for its receipt.
export function pendingCount(c: Counts) {
  return c.total - c.submitted - c.skipped - c.rejected - c.unconfirmed;
}

export function CampaignProgress({
  campaign,
  detail = false,
}: {
  campaign: Counts & Pick<Campaign, "state">;
  detail?: boolean;
}) {
  const { total, state, submitted } = campaign;
  if (!total) return null;
  const left = pendingCount(campaign);
  const done = total - left;
  const description = format(done) + " of " + format(total) + " processed";
  return (
    <span
      role="progressbar"
      aria-label="Campaign progress"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      aria-valuetext={description}
      title={description}
      className="inline-flex items-center gap-2.5 tabular-nums"
    >
      <Gauge
        value={done}
        max={total}
        showValue={false}
        size="small"
        color="text-foreground/85"
        bgcolor="text-foreground/15"
      />
      <span className={cn("text-left", detail && "flex flex-wrap items-baseline gap-x-2")}>
        <span className="block font-medium">
          {percentage(done, total)}
          {detail && " processed"}
        </span>
        {detail ? (
          <span className="text-muted-foreground">
            {format(done)} of {format(total)}
          </span>
        ) : (
          <span className="mt-0.5 hidden text-xs text-muted-foreground lg:block">
            {state === "completed"
              ? format(submitted) + " submitted"
              : format(left) +
                (state === "cancelled"
                  ? " cancelled"
                  : state === "scheduled"
                    ? " pending"
                    : " left")}
          </span>
        )}
      </span>
    </span>
  );
}

type Pace = Pick<Overview["queue"], "submittedLastMinute" | "fullMinute">;

// Count the last full minute before extrapolating. Never present the configured
// ceiling as a measured rate, or a countdown when the provider has stopped us.
export function SubmissionPace({ sample, remaining }: { sample: Pace; remaining: number }) {
  const n = sample.submittedLastMinute;
  const minutes = sample.fullMinute && n && remaining ? Math.ceil(remaining / n) : 0;
  const hours = Math.floor(minutes / 60);
  const duration = [hours && format(hours) + "h", minutes % 60 && format(minutes % 60) + "m"]
    .filter(Boolean)
    .join(" ");
  return (
    <span className="tabular-nums text-muted-foreground">
      {format(n)} submitted in the last minute
      {minutes > 0 && <span> · About {duration} left</span>}
    </span>
  );
}

export function CampaignLimits({ perMinute }: Pick<Overview["queue"], "perMinute">) {
  return (
    <p className="text-[13px] leading-5 text-muted-foreground">
      Campaigns share up to {format(perMinute)} sends per minute from this mailbox. Each recipient
      counts toward your mail plan. We retry automatically at rate limits and pause the campaign
      if your allowance runs out.
    </p>
  );
}

export function QueueRate({ queue }: { queue: Overview["queue"] }) {
  if (queue.retryAt && queue.campaigns) {
    const time = new Date(queue.retryAt);
    return (
      <span>
        Rate limited · Retrying at{" "}
        <time dateTime={time.toISOString()}>
          {time.toLocaleTimeString(undefined, {
            hour: "numeric",
            minute: "2-digit",
            second: "2-digit",
          })}
        </time>
      </span>
    );
  }
  return queue.campaigns > 1 ? (
    <span>
      {format(queue.campaigns)} campaigns share up to {format(queue.perMinute)}/min
    </span>
  ) : (
    <span>Up to {format(queue.perMinute)} newsletters/min</span>
  );
}
