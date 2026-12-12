"use client";

import { useId, type ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { optionCardSurface } from "./OptionCard";
import { cn } from "@/lib/utils";

export function providerChoiceGrid(count: number, compact = false) {
  return cn(
    "grid",
    compact
      ? [
          "gap-1 rounded-2xl bg-background/60 p-1 @min-[16rem]/options:grid-cols-2",
          count === 4 && "@min-[39rem]/options:grid-cols-4",
          count === 3 && "@min-[30rem]/options:grid-cols-3",
        ]
      : ["gap-2.5", count === 3 ? "@min-[42rem]/options:grid-cols-3" : "@min-[30rem]/options:grid-cols-2"],
  );
}

export function ProviderChoiceCards<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  compact = false,
  descriptionClassName,
}: {
  label: string;
  options: readonly { id: T; label: string; icon: ReactNode; description?: string }[];
  value?: T;
  onChange: (id: T) => void;
  disabled?: boolean;
  /** Inline choices for repeated editors. Keep the same native radio group. */
  compact?: boolean;
  descriptionClassName?: string;
}) {
  const group = useId();
  return (
    <fieldset disabled={disabled} className="@container/options min-w-0">
      <legend className="sr-only">{label}</legend>
      <div className={providerChoiceGrid(options.length, compact)}>
        {options.map((option) => {
          const selected = option.id === value;
          return (
            <label
              key={option.id}
              className={cn(
                "relative min-w-0 cursor-pointer",
                compact &&
                  options.length === 3 &&
                  "@min-[16rem]/options:@max-[30rem]/options:last:col-span-2",
              )}
            >
              <input
                className="peer sr-only"
                type="radio"
                name={group}
                value={option.id}
                checked={selected}
                onChange={() => onChange(option.id)}
              />
              <span
                className={cn(
                  "flex h-full items-center rounded-xl transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:opacity-50",
                  compact
                    ? [
                        "justify-center gap-2 px-2 py-2 text-xs font-medium",
                        selected
                          ? "bg-muted text-foreground"
                          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                      ]
                    : ["gap-3 border px-3.5 py-3.5", optionCardSurface(selected)],
                )}
              >
                {option.icon}
                <span className={compact ? "min-w-0 [overflow-wrap:anywhere]" : "min-w-0 flex-1"}>
                  <span
                    className={
                      compact ? undefined : "block text-sm font-semibold leading-tight text-foreground"
                    }
                  >
                    {option.label}
                  </span>
                  {option.description && (
                    <span
                      className={
                        compact
                          ? "sr-only"
                          : cn(
                              "mt-1 text-xs leading-snug text-muted-foreground",
                              descriptionClassName ?? "block",
                            )
                      }
                    >
                      {option.description}
                    </span>
                  )}
                </span>
                {!compact && (
                  <span
                    aria-hidden
                    className={cn(
                      "grid size-4 shrink-0 place-items-center rounded-full border",
                      selected
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-muted-foreground/40",
                    )}
                  >
                    {selected && <Icon name="check" className="size-3" />}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
