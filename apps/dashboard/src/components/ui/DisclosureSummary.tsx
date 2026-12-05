import type { ComponentProps } from "react";
import { DisclosureSummary as Summary } from "@repo/ui/disclosure";
import { cn } from "@/lib/utils";

export function DisclosureSummary({ className, ...props }: ComponentProps<"summary">) {
  return (
    <Summary
      {...props}
      className={cn(
        "rounded-md py-1 text-start transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 motion-reduce:transition-none [&>.disclosure-chevron]:text-muted-foreground",
        className,
      )}
    />
  );
}
