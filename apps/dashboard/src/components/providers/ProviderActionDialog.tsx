import { useId, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/Modal";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { useScopedMutation } from "@/hooks/use-scoped-resource";
import { Icon } from "@repo/ui/icons";

export function ProviderActionDialog({
  name,
  label,
  description,
  destructive,
  requireName,
  onConfirm,
  onClose,
}: {
  name: string;
  label: string;
  description: string;
  destructive?: boolean;
  requireName?: boolean;
  onConfirm(): Promise<unknown>;
  onClose(): void;
}) {
  const { t } = useI18n();
  const title = useId();
  const [entered, setEntered] = useState("");
  const mutation = useScopedMutation();
  const dismiss = () => {
    if (!mutation.busy) onClose();
  };
  const { dialog, onKeyDown } = useDialogFocus(dismiss);
  return (
    <Modal
      isOpen
      closable={!mutation.busy}
      showCloseButton={false}
      onClose={dismiss}
      width="100%"
      maxWidth="27rem"
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={title}
        aria-describedby={title + "-detail"}
        ref={dialog}
        onKeyDown={onKeyDown}
        tabIndex={-1}
        className="space-y-4 p-5 outline-none"
      >
        <h2 id={title} className="text-base font-semibold">
          {label} · <bdi>{name}</bdi>
        </h2>
        <p id={title + "-detail"} className="text-sm text-muted-foreground">
          {description}
        </p>
        {requireName && (
          <label className="grid gap-2 text-sm">
            <span>
              {t.servers.compute.deleteHint} <strong>{name}</strong>
            </span>
            <Input
              variant="filled"
              autoComplete="off"
              value={entered}
              onChange={(e) => setEntered(e.target.value)}
            />
          </label>
        )}
        {mutation.error && (
          <p role="alert" className="text-sm text-danger">
            {mutation.error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="secondary" disabled={mutation.busy} onClick={dismiss}>
            {t.settings.common.cancel}
          </Button>
          <Button
            size="sm"
            variant={destructive ? "destructive" : "default"}
            disabled={mutation.busy || (requireName && entered !== name)}
            onClick={async () => {
              if (
                await mutation.execute(async () => {
                  await onConfirm();
                  return true;
                })
              )
                onClose();
            }}
          >
            {mutation.busy && (
              <Icon name="spinner" aria-hidden className="motion-safe:animate-spin" />
            )}
            {label}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
