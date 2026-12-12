"use client";

import { useEffect, useId, type ReactNode } from "react";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";

export function MailPricingDialog({
  title, description, width, busy = false, onClose, children,
}: {
  title: string;
  description?: string;
  width: string;
  busy?: boolean;
  onClose(): void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dismiss = () => { if (!busy) onClose(); };
  const { dialog, onKeyDown } = useDialogFocus(dismiss);

  // Switching between plan cards and checkout can remove the focused button.
  useEffect(() => {
    if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
  });

  return (
    <Modal isOpen onClose={dismiss} closable={!busy} showCloseButton={false} width={width} maxWidth="100%">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? titleId + "-description" : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="@container/pricing min-w-0 space-y-4 p-5 outline-none"
      >
        <header className="flex items-center justify-between gap-4">
          <h2 id={titleId} className="text-lg font-semibold">{title}</h2>
          <Button type="button" size="icon" variant="ghost" disabled={busy} onClick={dismiss} aria-label={t.billing.planChange.close}>
            <Icon name="close" />
          </Button>
        </header>
        {description && <p id={titleId + "-description"} className="text-sm text-muted-foreground">{description}</p>}
        {children}
      </div>
    </Modal>
  );
}
