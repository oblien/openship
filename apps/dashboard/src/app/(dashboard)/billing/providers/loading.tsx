"use client";

import { useI18n } from "@/components/i18n-provider";
import { PageContainer } from "@/components/ui/PageContainer";
import { FormSkeleton, SkeletonBlock } from "@/components/ui/Skeleton";
import { ReportSkeleton } from "./ReportSkeleton";

export default function Loading() {
  const { t } = useI18n();
  return (
    <PageContainer className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2">
          <SkeletonBlock className="h-3 w-24" />
          <SkeletonBlock className="h-6 w-36" />
        </div>
        <SkeletonBlock className="h-10 w-36 rounded-xl" />
      </div>
      <FormSkeleton
        fields={1}
        label={t.billing.providerReports.account}
        className="rounded-2xl bg-card p-5"
      />
      <SkeletonBlock className="h-5 w-32" />
      <ReportSkeleton label={t.billing.providerReports.reports} />
    </PageContainer>
  );
}
