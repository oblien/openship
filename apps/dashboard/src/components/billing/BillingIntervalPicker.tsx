"use client";

import { annualSavingsPercent } from "@repo/core";
import { useI18n, interpolate } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";

type Dictionary = ReturnType<typeof useI18n>["t"];

/** "Save N%" for the Yearly button from the plans being offered: "Save up to N%"
 *  when they save different amounts, undefined when none is cheaper yearly. */
export function annualSavingsLabel(
  plans: readonly { price: { monthly: number | null; annual: number | null } }[],
  t: Dictionary,
): string | undefined {
  const percents = plans
    .map((plan) => annualSavingsPercent(plan.price.monthly, plan.price.annual))
    .filter((percent): percent is number => percent !== null);
  if (percents.length === 0) return undefined;
  const best = Math.max(...percents);
  return interpolate(
    percents.every((percent) => percent === best)
      ? t.billing.pricing.saveAnnual
      : t.billing.pricing.saveAnnualUpTo,
    { percent: String(best) },
  );
}

export function BillingIntervalPicker({
  value,
  onChange,
  disabled = false,
  annualBadge,
}: {
  value: "monthly" | "annual";
  onChange: (value: "monthly" | "annual") => void;
  disabled?: boolean;
  /** Finished "Save N%" text shown on the Yearly button. */
  annualBadge?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      className="inline-flex max-w-full gap-1 rounded-xl bg-muted/40 p-1"
      role="group"
      aria-label={t.billing.pricing.billingInterval}
    >
      {(["monthly", "annual"] as const).map((interval) => (
        <Button
          key={interval}
          type="button"
          size="sm"
          className="h-auto min-h-8 flex-wrap gap-y-1 py-1"
          aria-pressed={value === interval}
          onClick={() => onChange(interval)}
          disabled={disabled}
          variant={value === interval ? "secondary" : "ghost"}
        >
          {interval === "monthly" ? t.billing.pricing.monthly : t.billing.pricing.annual}
          {interval === "annual" && annualBadge && (
            <span className="rounded-full bg-success-bg px-2 py-0.5 text-xs font-semibold text-success">
              {annualBadge}
            </span>
          )}
        </Button>
      ))}
    </div>
  );
}
