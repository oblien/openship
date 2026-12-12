import { SkeletonBlock, SkeletonRegion, SkeletonRow } from "@/components/ui/Skeleton";

export function ReportSkeleton({ label }: { label: string }) {
  return (
    <SkeletonRegion label={label} className="divide-y divide-border/50 rounded-2xl bg-card">
      <div className="p-5">
        <SkeletonRow />
      </div>
      {[0, 1].map((item) => (
        <div className="flex items-center justify-between gap-3 px-5 py-4" key={item}>
          <SkeletonBlock className="h-3 w-32" />
          <SkeletonBlock className="h-4 w-16" />
        </div>
      ))}
    </SkeletonRegion>
  );
}
