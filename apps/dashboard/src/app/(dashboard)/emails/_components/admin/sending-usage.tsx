"use client";

import { useCallback, useState } from "react";
import type { MailQueueSnapshot } from "@repo/contracts/managed-mail";
import { Icon } from "@repo/ui/icons";
import { interpolate, useI18n } from "@/components/i18n-provider";
import { ResourceRing } from "@/components/billing/ResourceMeter";
import { OverviewStatCard } from "@/components/shared/OverviewStatCard";
import { Button } from "@/components/ui/button";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { managedMailApi } from "@/lib/api/managed-mail";
import { useSendingApi } from "../mail-sending-context";

type SendingUsage = Awaited<ReturnType<typeof managedMailApi.usage>>;

function activityInterval(usage: SendingUsage | null) {
  if (!usage) return 0;
  return usage.reserved24h || usage.reservedPeriod ? 10_000 : 60_000;
}

export function useSendingUsage(enabled: boolean, live = false) {
  const sendingApi = useSendingApi();
  return useScopedResource(
    useCallback(() => (enabled ? sendingApi.usage() : Promise.resolve(null)), [sendingApi, enabled]),
    enabled && live ? activityInterval : 0,
  );
}

function queueInterval(queue: MailQueueSnapshot | null) {
  if (!queue) return 0;
  return queue.total.pendingRecipients || queue.total.acceptedRecipients || queue.total.unknownMessages ? 10_000 : 60_000;
}

export function useSendingQueue(enabled: boolean) {
  const api = useSendingApi();
  return useScopedResource(useCallback(async () => enabled ? (await api.queue()).queue : null, [api, enabled]), queueInterval);
}

function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="mt-2 divide-y divide-border/40 text-xs tabular-nums">
      {rows.map(([label, value]) => (
        <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 last:pb-0">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function QueueActivity({ queue }: { queue: MailQueueSnapshot }) {
  const { t, locale } = useI18n();
  const c = t.emails.cloudClient;
  const q = c.queue;
  const [category, select] = useState<"total" | "marketing" | "transactional">("total");
  const stats = queue[category];
  const limit = queue.marketingLimit;
  const number = (n: number) => n.toLocaleString(locale);
  const age = stats.oldestPendingAgeSeconds;
  const duration = (seconds: number) => seconds.toLocaleString(locale, { style: "unit", unit: "second" });
  const paused = limit.hold || limit.paused;
  return (
    <div className="mt-3 border-t border-border/50 pt-3">
      <h4 className="text-sm font-medium">{q.title}</h4>
      {limit.hold && (
        <p role="status" className="mt-2 text-xs leading-relaxed text-amber-700 dark:text-amber-300">
          {q[limit.hold]} {q.review}
        </p>
      )}
      <Rows rows={[
        [c.newsletterRate, limit.hold ? c.marketingPaused : !limit.enabled ? c.marketingOff : paused ? c.marketingPaused
          : interpolate(c.recipientRate, { amount: number(limit.effectivePerSecond) })],
        [q.capacity, number(queue.marketing.pendingRecipients) + " / " + number(limit.maxPendingRecipients)
          + " · " + duration(limit.queueSeconds)],
      ]} />
      <div role="group" aria-label={q.title} className="mt-4 flex flex-wrap gap-1 rounded-lg bg-muted/60 p-1">
        {(["total", "transactional", "marketing"] as const).map(key => (
          <button type="button" key={key} aria-pressed={key === category} onClick={() => select(key)}
            className="flex-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm">
            {q[key]}
          </button>
        ))}
      </div>
      <Rows rows={[
        [q.pending, number(stats.pendingRecipients)],
        [q.oldest, age === null ? "—" : duration(age)],
        [q.accepted, number(stats.acceptedRecipients) + " · " + interpolate(c.recipientRate, { amount: number(stats.recipientsPerSecond) })],
        [q.unknown, number(stats.unknownMessages)],
      ]} />
      <details className="mt-3 border-t border-border/50 pt-3 text-xs">
        <summary className="cursor-pointer font-medium">{q.outcomes}</summary>
        <Rows rows={[
          [q.submissionFailures, number(stats.submissionFailures)],
          [q.deliveryFailures, number(stats.deliveryFailures)],
          [q.bounces, number(stats.bounces)],
          [q.complaints, number(stats.complaints)],
          [q.suppressed, number(stats.suppressed)],
        ]} />
      </details>
    </div>
  );
}

/** Plan allowance and provider-wide traffic have independent reads and error states. */
export function SendingActivity({ usage, loading, queue }: {
  usage: SendingUsage | null;
  loading: boolean;
  queue: ReturnType<typeof useSendingQueue>;
}) {
  const { t, locale } = useI18n();
  const c = t.emails.cloudClient;
  const showUsage = usage?.used24h != null && usage.reserved24h != null;
  if (!showUsage && !loading && !queue.data && !queue.loading && !queue.error) return null;
  return (
    <section aria-label={c.sendingActivity} className="rounded-xl border border-border/50 bg-card px-3.5 py-3">
      <h3 className="text-sm font-medium">{c.sendingActivity}</h3>
      {loading && <div className="mt-2 h-20 motion-safe:animate-pulse rounded-lg bg-muted/50" aria-busy="true" />}
      {showUsage && <Rows rows={[
        [c.recipients24h, interpolate(c.sentUsage, {
          used: usage.used24h.toLocaleString(locale), pending: usage.reserved24h.toLocaleString(locale),
        })],
        [c.dailyRemaining, Math.max(0, usage.policy.daily - usage.used24h - usage.reserved24h).toLocaleString(locale)],
        ...(usage.policy.recipientsPerMinute == null ? [] : [
          [c.planRate, interpolate(c.minuteRate, { amount: usage.policy.recipientsPerMinute.toLocaleString(locale) })] as [string, string],
        ]),
        [c.workspaceRate, interpolate(c.recipientRate, { amount: usage.policy.burst.toLocaleString(locale) })],
      ]} />}
      {queue.loading && <div className="mt-3 h-48 motion-safe:animate-pulse rounded-lg bg-muted/50" aria-busy="true" />}
      {queue.error ? (
        <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/50 pt-3 text-xs">
          <span>{c.queue.unavailable}</span>
          <Button variant="ghost" size="sm" onClick={queue.refresh}>{t.actions.refresh}</Button>
        </div>
      ) : queue.data && <QueueActivity queue={queue.data} />}
    </section>
  );
}

export function QuotaRing({
  used,
  limit,
  label,
  large = false,
}: {
  used: number | null;
  limit?: number | null;
  label: string;
  large?: boolean;
}) {
  const { locale } = useI18n();
  if (limit === 0 && used !== null)
    return (
      <span
        aria-hidden="true"
        className={`flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground ${large ? "size-16" : "size-10"}`}
      >
        <Icon name="ban" className={large ? "size-6" : "size-4"} />
      </span>
    );
  const percentage =
    used !== null && limit != null && limit > 0 ? Math.min(100, (used * 100) / limit) : null;
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 0,
  });
  const display =
    percentage === null
      ? "—"
      : percentage > 0 && percentage < 1
        ? "<" + percent.format(0.01)
        : percent.format(Math.floor(percentage) / 100);
  return (
    <ResourceRing label={label} used={used} max={limit} large={large}>
      <span
        className={
          large ? "text-sm font-semibold tabular-nums" : "text-[11px] font-semibold tabular-nums"
        }
      >
        {display}
      </span>
    </ResourceRing>
  );
}

interface SendingQuotaCardProps {
  compact?: boolean;
  usage?: SendingUsage | null;
  allowance?: number;
  inactive?: boolean;
  loading?: boolean;
  onRetry?: () => void;
}

export function SendingQuotaCard({
  compact = false,
  usage,
  allowance,
  inactive,
  loading,
  onRetry,
}: SendingQuotaCardProps) {
  const { t, locale } = useI18n();
  const c = t.emails.cloudClient;
  const limit = usage?.policy.period ?? allowance;
  const used = usage?.usedPeriod ?? (inactive ? 0 : null);
  const reserved = usage?.reservedPeriod ?? (inactive ? 0 : null);
  const remaining =
    limit != null && used !== null && reserved !== null
      ? Math.max(0, limit - used - reserved)
      : null;
  const number = (value?: number | null) => value?.toLocaleString(locale) ?? "—";
  const breakdown = used !== null && reserved !== null && (
    <>
      <span>{interpolate(c.sentUsage, { used: number(used), pending: number(reserved) })}</span>
      {remaining !== null && (
        <span className="block">
          {interpolate(c.recipientsLeft, { amount: number(remaining) })}
        </span>
      )}
    </>
  );
  return (
    <OverviewStatCard
      label={c.monthlySending}
      hint={!loading && <>{compact && breakdown}<span className="block">{c.attachmentCost}</span></>}
      icon={<Icon name="send" />}
      loading={loading}
      value={number(used)}
      limit={number(limit)}
      indicator={<QuotaRing large={!compact} label={c.monthlySending} used={used} limit={limit} />}
      subtext={
        breakdown ? (
          !compact && breakdown
        ) : (
          <>
            {t.billing.resourceOverview.unavailable}
            {onRetry && (
              <Button size="sm" variant="link" onClick={onRetry}>
                {t.actions.retry}
              </Button>
            )}
          </>
        )
      }
    />
  );
}
