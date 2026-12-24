"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

/**
 * "Domain: <picker>" toolbar shared by every domain-scoped tab (Mailboxes,
 * Aliases, DNS). One component so the three cannot drift, and so all three use
 * the dashboard's own CustomSelect rather than a native <select> — a native one
 * renders the OS widget, which ignores the theme entirely.
 *
 * Children render after the picker; pass `ms-auto` on them for right-aligned
 * meta (counts, flags).
 */

import type { ReactNode } from "react";
import { CustomSelect } from "@/components/ui/CustomSelect";

export function DomainPicker({
  label,
  value,
  domains,
  onChange,
  loading,
  loadingLabel,
  children,
  compact = false,
  disabled,
}: {
  label: string;
  value: string;
  domains: string[];
  onChange: (domain: string) => void;
  loading?: boolean;
  loadingLabel: string;
  children?: ReactNode;
  compact?: boolean;
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2.5">
      <span className={!compact && domains.length > 1 ? "text-sm text-muted-foreground" : "sr-only"}>{label}</span>
      {loading ? (
        <div className="inline-flex items-center gap-2 rounded-2xl border border-border/50 bg-muted/40 px-4 py-3">
          <UiIcon name="spinner" className="size-3.5 animate-spin text-muted-foreground" />
          <span className="text-sm text-muted-foreground">{loadingLabel}</span>
        </div>
      ) : domains.length <= 1 ? (
        value && <span className="inline-flex min-w-0 items-center gap-2 break-all rounded-lg bg-muted/50 px-3 py-2 text-sm">
          <UiIcon name="globe" className="size-4 text-muted-foreground" /><bdi>{value}</bdi>
        </span>
      ) : (
        <CustomSelect
          aria-label={label}
          className={compact ? "w-56 max-w-full" : "min-w-[220px] max-w-[320px]"}
          variant={compact ? "filled" : "default"}
          triggerClassName={compact ? "h-9 bg-muted/60 hover:bg-muted" : undefined}
          disabled={disabled}
          value={value}
          options={domains.map((d) => ({ value: d, label: d }))}
          onChange={onChange}
        />
      )}
      {children}
    </div>
  );
}
