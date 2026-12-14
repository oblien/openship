"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import React, { useState } from "react";
import { cn } from "@/lib/utils";
import { DismissiblePopover } from "./Popover";

export interface MenuAction {
  id: string;
  /** Omit `label` (and `onClick`) to render a pure horizontal divider row. */
  label?: string;
  icon?: React.ReactNode;
  onClick?: () => void;
  variant?: "default" | "danger" | "success" | "warning";
  disabled?: boolean;
  /** Render a horizontal rule after this item (or as this item when `label` is omitted). */
  divider?: boolean;
}

interface DropdownMenuProps {
  actions: MenuAction[];
  trigger?: React.ReactNode;
  align?: "left" | "right";
  className?: string;
  triggerClassName?: string;
  menuClassName?: string;
  disabled?: boolean;
  /** Accessible name for the icon-only trigger (also its tooltip). */
  triggerLabel?: string;
  onOpenChange?: (open: boolean) => void;
}

const DropdownMenu: React.FC<DropdownMenuProps> = ({
  actions,
  trigger,
  align = "right",
  className = "",
  triggerClassName = "",
  menuClassName,
  disabled = false,
  triggerLabel,
  onOpenChange,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const changeOpen = React.useCallback((open: boolean) => {
    setIsOpen(open);
    onOpenChange?.(open);
  }, [onOpenChange]);

  const handleActionClick = (action: MenuAction) => {
    if (!action.disabled && action.onClick) {
      action.onClick();
      changeOpen(false);
    }
  };

  const getVariantStyles = (variant: MenuAction["variant"]) => {
    switch (variant) {
      case "danger":
        return {
          color: "var(--color-danger)",
          hoverBg: "rgba(239, 68, 68, 0.08)",
        };
      case "success":
        return {
          color: "var(--color-success)",
          hoverBg: "rgba(16, 185, 129, 0.08)",
        };
      case "warning":
        return {
          color: "var(--color-warning)",
          hoverBg: "rgba(245, 158, 11, 0.08)",
        };
      default:
        return {
          color: "var(--foreground)",
          hoverBg: "var(--muted)",
        };
    }
  };

  return (
    <DismissiblePopover
      open={isOpen}
      onOpenChange={changeOpen}
      // While open, lift the wrapper above sibling menus that share its z-index
      // (e.g. the next project card's trigger), which would otherwise paint
      // over this menu because they come later in the DOM.
      className={cn("relative", className, isOpen && "z-50")}
    >
      {/* Trigger Button */}
      <button
        onClick={() => !disabled && changeOpen(!isOpen)}
        disabled={disabled}
        className={`${triggerClassName ||
          `p-2 rounded-lg transition-all duration-200 ${
            disabled
              ? "opacity-50 cursor-not-allowed"
              : "hover:bg-muted active:bg-muted/80"
          }`
        }`}
        type="button"
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-expanded={isOpen}
        style={{
          backgroundColor: isOpen && !triggerClassName ? "var(--muted)" : undefined,
        }}
      >
        {trigger || <UiIcon name="more" className="w-4 h-4 text-muted-foreground" />}
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <div
          className={cn(
            "absolute z-50 mt-2 min-w-[220px] rounded-2xl border border-border/60 bg-popover/70 backdrop-blur-xl shadow-xl shadow-black/[0.08] overflow-hidden animate-in fade-in slide-in-from-top-2 duration-200",
            align === "right" ? "end-0" : "start-0",
            menuClassName,
          )}
        >
          <div className="py-2 px-2 flex flex-col">
            {actions.map((action, index) => {
              // Pure divider row - no button, just a line
              if (!action.label && action.divider) {
                return <div key={action.id} className="my-2 mx-3 border-t border-border/50" />;
              }

              const styles = getVariantStyles(action.variant);
              return (
                <React.Fragment key={action.id}>
                  <button
                    onClick={() => handleActionClick(action)}
                    disabled={action.disabled}
                    className={`w-full hover:bg-foreground/[0.06] active:bg-foreground/[0.1] px-3 py-2.5 text-start flex items-center gap-3 transition-all duration-200 rounded-xl ${action.disabled
                        ? "opacity-50 cursor-not-allowed"
                        : "cursor-pointer"
                      }`}
                    type="button"
                    style={{
                      color: action.disabled ? "var(--muted-foreground)" : styles.color,
                    }}
                  >
                    {action.icon && (
                      <div className="icon-wrapper w-5 h-5 flex items-center justify-center flex-shrink-0 transition-transform duration-200">
                        {action.icon}
                      </div>
                    )}
                    <span className="text-sm font-medium truncate" title={action.label}>
                      {action.label}
                    </span>
                  </button>
                  {action.divider && index < actions.length - 1 && (
                    <div className="my-2 mx-3 border-t border-border/50" />
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>
      )}
    </DismissiblePopover>
  );
};

export default DropdownMenu;
