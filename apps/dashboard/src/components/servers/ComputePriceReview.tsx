import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";
import type { ComputePriceEstimate } from "@repo/contracts";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

import { computePriceFormats, estimatedMonthlyHours, monthlyCost } from "./compute-pricing";

export function ComputePriceReview({
  estimate,
  pending,
  retry,
  calculator,
}: {
  estimate: ComputePriceEstimate | null;
  pending: boolean;
  retry: () => void;
  calculator?: { url: string; label: string };
}) {
  const { t, locale } = useI18n();
  const copy = t.servers.compute.pricing;
  const { hourly, monthly } = computePriceFormats(locale);

  const items = estimate
    ? [
        {
          label: copy.compute,
          detail: hourly.format(estimate.computeHourly) + copy.hour,
          monthly: monthlyCost(estimate.computeHourly),
        },
        { label: t.servers.overview.disk, monthly: estimate.diskMonthly },
        { label: copy.address, monthly: monthlyCost(estimate.ipv4Hourly) },
      ]
    : [];
  const total = items.reduce((sum, item) => sum + item.monthly, 0);
  const waitingForEstimate = pending && !estimate;
  return (
    <section
      aria-label={copy.title}
      aria-live="polite"
      aria-busy={pending}
      className="rounded-xl bg-background px-4 py-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium">{copy.title}</h3>
        {waitingForEstimate ? (
          <SkeletonBlock className="h-6 w-20" />
        ) : (
          estimate && (
            <strong className="text-xl font-semibold tabular-nums">
              <bdi>{monthly.format(total)}</bdi>
            </strong>
          )
        )}
      </div>
      {waitingForEstimate ? (
        <SkeletonRegion
          label={copy.loading}
          className="mt-3 space-y-2 border-t border-border/50 pt-3"
        >
          {[copy.compute, t.servers.overview.disk, copy.address].map((label) => (
            <div key={label} className="flex h-5 items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">{label}</span>
              <SkeletonBlock className="h-3 w-12" />
            </div>
          ))}
        </SkeletonRegion>
      ) : estimate ? (
        <>
          <dl className="mt-3 space-y-2 border-t border-border/50 pt-3 text-sm">
            {items.map(({ label, detail, monthly: amount }) => (
              <div key={label} className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">
                  {label}
                  {detail && <bdi className="ms-2 text-xs">{detail}</bdi>}
                </dt>
                <dd className="tabular-nums">
                  <bdi>{monthly.format(amount)}</bdi>
                </dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
            {copy.basis.replace("{hours}", estimatedMonthlyHours.toLocaleString(locale))}
          </p>
        </>
      ) : (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">{copy.unavailable}</p>
          {calculator ? (
            <Button asChild size="sm" variant="secondary">
              <a href={calculator.url} target="_blank" rel="noopener noreferrer">
                {calculator.label} ↗
              </a>
            </Button>
          ) : (
            <Button type="button" size="sm" variant="secondary" onClick={retry}>
              {t.servers.networks.retry}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
