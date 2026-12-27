import type { ComponentProps, ReactNode } from "react";
import { DisclosureSummary as Summary } from "@repo/ui/disclosure";
import { cn } from "@/lib/utils";

export function DisclosureSummary({ className, valueLabel, ...props }: ComponentProps<"summary"> & { valueLabel?: ReactNode }) {
  return (
    <Summary
      {...props}
      valueLabel={valueLabel && (
        <span className="ms-auto min-w-0 max-w-[58%] text-end text-xs font-medium text-muted-foreground">
          {valueLabel}
        </span>
      )}
      className={cn(
        "rounded-md py-1 text-start transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 motion-reduce:transition-none [&>.disclosure-chevron]:text-muted-foreground",
        valueLabel && "[&>.disclosure-chevron]:order-last",
        className,
      )}
    />
  );
}
