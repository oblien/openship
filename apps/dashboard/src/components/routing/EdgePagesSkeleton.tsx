import { useI18n } from "@/components/i18n-provider";

import { SkeletonBlock, SkeletonRegion } from "@/components/ui/Skeleton";

/** Match the editor's sections instead of pulsing an empty card surface. */
export function EdgePagesSkeleton({ server = false }: { server?: boolean }) {
  const { t } = useI18n();
  return (
    <SkeletonRegion label={t.widgets.routing.pages.loading} className="space-y-4">
      <div aria-hidden="true" className="space-y-4">
        {!server && (
          <>
            <SkeletonBlock className="max-w-full h-10 w-64" />
            <div className="space-y-3 rounded-2xl bg-card p-5">
              <div className="flex items-center justify-between gap-5">
                <SkeletonBlock className="max-w-full h-5 w-40" />
                <SkeletonBlock className="max-w-full h-6 w-10 shrink-0 rounded-full" />
              </div>
              <SkeletonBlock className="max-w-full h-3 w-3/4" />
            </div>
          </>
        )}
        {["files", "errors"].map((section) => (
          <div key={section} className="space-y-4 rounded-2xl bg-card p-5">
            <div className="flex items-center justify-between gap-5">
              <SkeletonBlock className="max-w-full h-5 w-28" />
              <SkeletonBlock className="max-w-full h-8 w-24 shrink-0 rounded-xl" />
            </div>
            <SkeletonBlock className="max-w-full h-3 w-2/3" />
            <SkeletonBlock className="max-w-full h-10 w-full rounded-xl" />
          </div>
        ))}
        {server && (
          <div className="space-y-4 rounded-2xl bg-card p-5">
            <SkeletonBlock className="max-w-full h-5 w-44" />
            <SkeletonBlock className="max-w-full h-3 w-3/4" />
            <SkeletonBlock className="max-w-full h-10 w-full rounded-xl" />
          </div>
        )}
      </div>
    </SkeletonRegion>
  );
}
