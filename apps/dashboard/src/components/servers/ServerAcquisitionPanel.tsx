import { type ReactNode, useId, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

export type ServerAcquisition = "create" | "connect";

/** A choice displays a form. Only its submit action may provision or attach a machine. */
export function ServerAcquisitionPanel({
  defaultIntent,
  canConnect = true,
  createLabel,
  busy,
  children,
  layout,
}: {
  defaultIntent: ServerAcquisition;
  canConnect?: boolean;
  createLabel: string;
  busy: boolean;
  children: (intent: ServerAcquisition) => ReactNode;
  layout?: (form: ReactNode, intent: ServerAcquisition) => ReactNode;
}) {
  const [selected, setSelected] = useState<ServerAcquisition>();
  const intent = canConnect ? (selected ?? defaultIntent) : "create";
  const group = useId();
  const { t } = useI18n();
  const copy = t.servers.providerPicker;
  const form = (
    <div className="space-y-4">
      {canConnect ? (
        <fieldset disabled={busy} className="grid grid-cols-2 rounded-xl bg-muted/65 p-1">
          <legend className="sr-only">{copy.method}</legend>
          {(["create", "connect"] as const).map((mode) => (
            <label key={mode} className="min-w-0 cursor-pointer">
              <input
                type="radio"
                name={group}
                className="peer sr-only"
                checked={intent === mode}
                onChange={() => setSelected(mode)}
              />
              <span className="flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-center text-sm font-medium leading-tight text-muted-foreground peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-disabled:opacity-60">
                <Icon name={mode === "create" ? "server" : "link"} className="size-4 shrink-0" />
                {mode === "create" ? createLabel : copy.connect}
              </span>
            </label>
          ))}
        </fieldset>
      ) : (
        <h2 className="text-base font-semibold text-foreground">{createLabel}</h2>
      )}
      {children(intent)}
    </div>
  );
  return layout ? layout(form, intent) : form;
}
