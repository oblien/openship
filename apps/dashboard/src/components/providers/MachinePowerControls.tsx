import { useState } from "react";
import type { VmPowerAction } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { ProviderActionDialog } from "./ProviderActionDialog";

export function MachinePowerControls({
  name,
  actions,
  onPower,
  deallocate,
}: {
  name: string;
  deallocate?: boolean;
  actions: readonly VmPowerAction[];
  onPower(action: VmPowerAction): Promise<unknown>;
}) {
  const { t } = useI18n();
  const copy = t.servers.compute.power;
  const [selected, setSelected] = useState<VmPowerAction>();
  const label = (action: VmPowerAction) =>
    action === "stop" && deallocate ? copy.deallocate : copy[action];
  return (
    <>
      {actions.map((action) => (
        <Button key={action} size="sm" variant="secondary" onClick={() => setSelected(action)}>
          <Icon name={action === "start" ? "play" : "square"} aria-hidden />
          {label(action)}
        </Button>
      ))}
      {selected && actions.includes(selected) && (
        <ProviderActionDialog
          name={name}
          label={label(selected)}
          description={selected === "stop" ? copy.stopHint : copy.startHint}
          destructive={selected === "stop"}
          onClose={() => setSelected(undefined)}
          onConfirm={() => onPower(selected)}
        />
      )}
    </>
  );
}
