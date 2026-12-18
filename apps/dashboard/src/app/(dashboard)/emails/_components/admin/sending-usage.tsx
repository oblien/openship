"use client";

import { useCallback } from "react";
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

/** Daily units count recipients, unlike monthly units which can include attachment charges. */
export function SendingActivity({ usage, loading }: { usage: SendingUsage | null; loading: boolean }) {
  const { t, locale } = useI18n();
  const c = t.emails.cloudClient;
  if (loading) return <div className="h-32 animate-pulse rounded-xl bg-muted/50" aria-busy="true" />;
  if (!usage || usage.used24h == null || usage.reserved24h == null) return null;
  const { used24h, reserved24h, policy } = usage;
  const marketing = policy.marketing;
  const rate = (amount: number) => interpolate(c.recipientRate, { amount: amount.toLocaleString(locale) });
  const rows = [
    [c.recipients24h, interpolate(c.sentUsage, {
      used: used24h.toLocaleString(locale), pending: reserved24h.toLocaleString(locale),
    })],
    [c.dailyRemaining, Math.max(0, policy.daily - used24h - reserved24h).toLocaleString(locale)],
    [c.workspaceRate, rate(policy.burst)],
  ];
  if (marketing) {
    const capacity = Math.min(marketing.maxPerSecond, Math.floor(policy.burst * (100 - marketing.reservedPercent) / 100));
    rows.push([c.newsletterRate, !capacity ? c.marketingOff : marketing.paused ? c.marketingPaused : rate(capacity)]);
  }
  return (
    <section aria-label={c.sendingActivity} className="rounded-xl border border-border/50 bg-card px-3.5 py-3">
      <h3 className="text-sm font-medium">{c.sendingActivity}</h3>
      <dl className="mt-2 divide-y divide-border/40 text-xs">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 last:pb-0">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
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
