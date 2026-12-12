import { SkeletonBlock, SkeletonRow } from "@/components/ui/Skeleton";

export function ComposeServiceSkeleton() {
  return (
    <div aria-hidden="true" className="space-y-5">
      {[0, 1].map((index) => (
        <div key={index} className="space-y-4 rounded-2xl bg-card px-5 py-4">
          <SkeletonRow />
          <div className="grid grid-cols-2 gap-3 border-t border-border/50 pt-5">
            <SkeletonBlock className="h-11 rounded-xl" />
            <SkeletonBlock className="h-11 rounded-xl" />
          </div>
        </div>
      ))}
    </div>
  );
}
