"use client";

import { usePathname } from "next/navigation";
import { useI18n } from "@/components/i18n-provider";
import { PricingCardGrid } from "@/components/billing/PricingCard";
import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";

export function BillingPlansSkeleton({ label }: { label?: string }) {
  const { t } = useI18n();
  return (
    <SkeletonRegion label={label ?? t.billing.usage.breakdown.loading} className="@container/pricing">
      <PricingCardGrid count={4}>
        {[1, 2, 3, 4].map((item) => (
          <div key={item} aria-hidden="true" className="min-w-0 space-y-5 rounded-2xl bg-card p-5">
            <div className="flex items-center gap-3">
              <SkeletonBlock className="size-12 shrink-0 rounded-xl" />
              <SkeletonBlock className="h-5 w-24 max-w-[55%]" />
            </div>
            <div className="space-y-2">
              <SkeletonBlock className="h-3.5 w-5/6" />
              <SkeletonBlock className="h-3.5 w-3/5" />
            </div>
            <div className="space-y-2">
              <SkeletonBlock className="h-10 w-28 max-w-full" />
              <SkeletonBlock className="h-3 w-1/2" />
            </div>
            <SkeletonBlock className="h-10 w-full rounded-xl" />
            {[1, 2, 3, 4, 5].map((row) => (
              <div key={row} className="flex justify-between">
                <SkeletonBlock className="h-3.5 w-1/2" />
                <SkeletonBlock className="h-3.5 w-1/5" />
              </div>
            ))}
          </div>
        ))}
      </PricingCardGrid>
    </SkeletonRegion>
  );
}

export default function BillingTabSkeleton() {
  const pathname = usePathname();
  const { t } = useI18n();
  if (pathname.endsWith("/plans")) return <BillingPlansSkeleton />;
  return (
    <SkeletonRegion label={t.billing.usage.breakdown.loading}>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px] xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="@container/skeleton space-y-4 rounded-2xl bg-card p-5">
          <SkeletonBlock className="h-5 w-36" />
          <SkeletonBlock className="h-4 w-64 max-w-full" />
          <div className="grid gap-3 @min-[28rem]/skeleton:grid-cols-2">
            {[1, 2, 3, 4].map((item) => (
              <div key={item} className="flex items-center gap-3 rounded-xl bg-muted/30 p-3">
                <SkeletonBlock className="size-10 shrink-0 rounded-full" />
                <div className="space-y-2">
                  <SkeletonBlock className="h-3 w-20" />
                  <SkeletonBlock className="h-6 w-24" />
                </div>
              </div>
            ))}
          </div>
          <SkeletonBlock className="h-16 w-full rounded-xl" />
        </div>
        <div className="space-y-4 rounded-2xl bg-card p-5">
          <SkeletonBlock className="h-4 w-24" />
          <SkeletonBlock className="h-6 w-36" />
          <SkeletonBlock className="h-8 w-20" />
          <SkeletonBlock className="h-16 w-full rounded-xl" />
          <SkeletonBlock className="h-10 w-full rounded-xl" />
        </div>
      </div>
    </SkeletonRegion>
  );
}
