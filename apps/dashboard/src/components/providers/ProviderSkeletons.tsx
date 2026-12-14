"use client";

import { useI18n } from "@/components/i18n-provider";
import { PageContainer } from "@/components/ui/PageContainer";
import { SkeletonBlock, SkeletonList, SkeletonRegion, SkeletonRow } from "@/components/ui/Skeleton";
import { ServerSetupColumns } from "@/components/servers/ServerSetupColumns";
import { ProviderColumns, ProviderGallery } from "./ProviderLayout";

function SummarySkeleton() {
  return (
    <div className="space-y-4 p-5">
      <SkeletonBlock className="h-4 w-24" />
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-center justify-between gap-4">
          <SkeletonBlock className="h-3 w-24" />
          <SkeletonBlock className="h-3 w-12" />
        </div>
      ))}
    </div>
  );
}

export function ProviderResourceSkeleton() {
  const { t } = useI18n();
  return (
    <SkeletonRegion label={t.settings.common.loading}>
      <ServerSetupColumns
        sidebar={
          <div className="rounded-2xl bg-card">
            <SummarySkeleton />
          </div>
        }
      >
        <div className="space-y-5 rounded-2xl bg-card p-5">
          <SkeletonRow />
          <SkeletonBlock className="h-10 w-full rounded-xl" />
          <SkeletonBlock className="h-10 w-28 rounded-xl" />
        </div>
      </ServerSetupColumns>
    </SkeletonRegion>
  );
}

export function ProviderPageSkeleton({ view }: { view: "directory" | "accounts" | "resource" }) {
  const { t } = useI18n();
  const label = t.settings.common.loading;
  return (
    <PageContainer className="space-y-5">
      <div className="flex min-h-8 items-center gap-3">
        {view === "resource" && <SkeletonBlock className="size-9 rounded-xl" />}
        {view !== "directory" && <SkeletonBlock className="size-11 rounded-xl" />}
        <SkeletonBlock className="h-6 w-48 max-w-full" />
      </div>
      {view === "resource" ? (
        <ProviderResourceSkeleton />
      ) : (
        <ProviderColumns sidebar={<SummarySkeleton />}>
          {view === "directory" ? (
            <SkeletonRegion label={label}>
              <ProviderGallery label={t.dashboard.nav.providers}>
                {Array.from({ length: 6 }, (_, index) => (
                  <li key={index} className="space-y-3 rounded-2xl bg-card p-4">
                    <SkeletonRow />
                    <div className="border-t border-border/50 pt-2.5">
                      <SkeletonBlock className="h-3.5 w-20" />
                    </div>
                  </li>
                ))}
              </ProviderGallery>
            </SkeletonRegion>
          ) : (
            <div className="overflow-hidden rounded-2xl bg-card">
              <div className="border-b border-border/50 px-5 py-4">
                <SkeletonBlock className="h-5 w-28" />
              </div>
              <SkeletonList label={label} rowClassName="px-5 py-4" />
            </div>
          )}
        </ProviderColumns>
      )}
    </PageContainer>
  );
}
