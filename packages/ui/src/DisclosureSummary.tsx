import type { ComponentProps, ReactNode } from "react";
import { Icon } from "./icons";

/** The surrounding details element owns keyboard interaction and the open state. */
export function DisclosureSummary({
  children,
  valueLabel,
  className = "",
  ...props
}: ComponentProps<"summary"> & { valueLabel?: ReactNode }) {
  return (
    <summary {...props} className={`disclosure-summary ${className}`.trim()}>
      <Icon name="chevron-down" aria-hidden="true" className="disclosure-chevron" />
      <span className="min-w-0">{children}</span>
      {valueLabel}
    </summary>
  );
}
