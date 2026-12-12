import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function SkeletonBlock({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("block rounded-md bg-foreground/[0.07] motion-safe:animate-pulse", className)}
    />
  );
}

export function SkeletonRegion({
  children,
  label,
  className,
}: {
  children: ReactNode;
  label: string;
  className?: string;
}) {
  return (
    <div role="status" aria-label={label} aria-busy="true" className={className}>
      {children}
    </div>
  );
}

export function SkeletonRow() {
  return (
    <div aria-hidden="true" className="flex min-w-0 items-center gap-3">
      <SkeletonBlock className="size-9 shrink-0 rounded-xl" />
      <div className="min-w-0 flex-1 space-y-2">
        <SkeletonBlock className="h-3.5 w-32 max-w-[75%]" />
        <SkeletonBlock className="h-2.5 w-20 max-w-[55%]" />
      </div>
      <SkeletonBlock className="h-3 w-10 shrink-0" />
    </div>
  );
}

export function SkeletonList({
  label,
  count = 3,
  className,
  rowClassName = "py-3",
}: {
  label: string;
  count?: number;
  className?: string;
  rowClassName?: string;
}) {
  return (
    <SkeletonRegion label={label} className={cn("divide-y divide-border/50", className)}>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={rowClassName}>
          <SkeletonRow />
        </div>
      ))}
    </SkeletonRegion>
  );
}

export function FormSkeleton({
  label,
  fields = 2,
  className,
}: {
  label: string;
  fields?: number;
  className?: string;
}) {
  return (
    <SkeletonRegion label={label} className={cn("space-y-4", className)}>
      {Array.from({ length: fields }, (_, index) => (
        <div key={index} className="space-y-2">
          <SkeletonBlock className="h-3 w-24 max-w-full" />
          <SkeletonBlock className="h-11 w-full rounded-xl" />
        </div>
      ))}
    </SkeletonRegion>
  );
}
