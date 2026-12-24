"use client";

import { useI18n } from "@/components/i18n-provider";
import { PageContainer } from "@/components/ui/PageContainer";
import { FormSkeleton, SkeletonBlock } from "@/components/ui/Skeleton";

export default function SettingsSkeleton() {
  const { t } = useI18n();
  return (
    <PageContainer>
      <SkeletonBlock className="mb-6 h-7 w-36" />
      <SkeletonBlock className="mb-4 h-10 w-full rounded-xl lg:hidden" />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
        <FormSkeleton
          label={t.settings.common.loading}
          fields={3}
          className="rounded-2xl bg-card p-5"
        />
        <aside
          aria-hidden="true"
          className="hidden space-y-3 self-start rounded-2xl bg-card p-5 lg:block"
        >
          {[0, 1, 2, 3].map((index) => (
            <SkeletonBlock key={index} className="h-8 w-full" />
          ))}
        </aside>
      </div>
    </PageContainer>
  );
}
