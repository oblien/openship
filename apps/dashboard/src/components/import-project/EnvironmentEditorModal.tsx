"use client";

import { useId, type ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";

interface EnvironmentEditorModalProps {
  isOpen: boolean;
  pendingText: boolean;
  onClose: () => void;
  closeLabel: string;
  title: string;
  subtitle: ReactNode;
  headerExtra?: ReactNode;
  children: ReactNode;
}

export function EnvironmentEditorModal({
  isOpen,
  pendingText,
  onClose,
  closeLabel,
  title,
  subtitle,
  headerExtra,
  children,
}: EnvironmentEditorModalProps) {
  const titleId = useId();
  const { dialog, onKeyDown } = useDialogFocus(() => {
    if (!pendingText) onClose();
  }, isOpen);

  return (
    <Modal
      isOpen={isOpen}
      closable={!pendingText}
      onClose={onClose}
      width="100%"
      maxWidth="760px"
      maxHeight="86dvh"
      overflow="hidden"
      showCloseButton={false}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="flex min-h-0 flex-col outline-none"
      >
        <header className="shrink-0 border-b border-border/50 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10">
              <Icon name="key" className="size-5 text-primary" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-sm font-semibold">
                {title}
              </h2>
              <p className="text-xs text-muted-foreground">{subtitle}</p>
            </div>
            <button
              type="button"
              disabled={pendingText}
              onClick={onClose}
              className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              aria-label={closeLabel}
            >
              <Icon name="close" className="size-4" />
            </button>
          </div>
          {headerExtra}
        </header>
        <div className="min-h-0 overflow-y-auto">{children}</div>
      </div>
    </Modal>
  );
}
