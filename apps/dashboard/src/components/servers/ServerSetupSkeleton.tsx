"use client";

import { useI18n } from "@/components/i18n-provider";
import { PageContainer } from "@/components/ui/PageContainer";
import { FormSkeleton, SkeletonBlock } from "@/components/ui/Skeleton";
import { ServerSetupColumns } from "./ServerSetupColumns";

export function ServerSetupSkeleton({ sidebar = true }: { sidebar?: boolean }) {
  const { t } = useI18n();
  const form = (
    <FormSkeleton
      label={t.settings.common.loading}
      fields={3}
      className="rounded-2xl bg-card p-5"
    />
  );
  return (
    <PageContainer>
      <div className="mb-6 flex items-center gap-3">
        <SkeletonBlock className="size-8 shrink-0 rounded-lg" />
        <SkeletonBlock className="h-6 w-48 max-w-full" />
      </div>
      {sidebar ? (
        <ServerSetupColumns
          sidebar={
            <div className="space-y-4 rounded-2xl bg-card p-5">
              <SkeletonBlock className="h-4 w-28" />
              <SkeletonBlock className="h-3 w-full" />
              <SkeletonBlock className="h-3 w-2/3" />
              <SkeletonBlock className="h-9 w-full rounded-xl" />
            </div>
          }
        >
          {form}
        </ServerSetupColumns>
      ) : (
        form
      )}
    </PageContainer>
  );
}
