import { useCallback, useEffect, useState } from "react";
import { Icon } from "@repo/ui/icons";
import { oblienVmConsoleUrl, type VmPowerAction } from "@repo/core";
import { Button } from "@/components/ui/button";
import { SkeletonRow } from "@/components/ui/Skeleton";
import { useI18n } from "@/components/i18n-provider";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { connectedVmPower } from "@/lib/api/compute-destinations";
import { MachinePowerControls } from "./MachinePowerControls";

const changing = new Set([
  "starting",
  "stopping",
  "creating",
  "provisioning",
  "resuming",
  "pausing",
]);

export function ConnectedVmControls({
  credentialId,
  vmId,
  name,
  showName,
}: {
  credentialId: string;
  vmId: string;
  name: string;
  showName: boolean;
}) {
  const { t } = useI18n();
  const [request, setRequest] = useState<{ target: string; until: number }>();
  const waiting = useCallback(
    (state: string) => !!request && request.target !== state && Date.now() < request.until,
    [request],
  );
  const interval = useCallback(
    ({ state }: { state: string }) => (changing.has(state) || waiting(state) ? 4000 : 0),
    [waiting],
  );
  const live = useScopedResource(
    useCallback(
      () => connectedVmPower("getConnectedVmPower", { credentialId, vmId }),
      [credentialId, vmId],
    ),
    interval,
  );
  useEffect(() => {
    if (request && live.data?.state === request.target) setRequest(undefined);
  }, [request, live.data]);
  async function change(power: VmPowerAction) {
    try {
      await connectedVmPower("setConnectedVmPower", { credentialId, vmId, power });
      setRequest({ target: power === "start" ? "running" : "stopped", until: Date.now() + 90_000 });
    } finally {
      live.refresh();
    }
  }
  return (
    <div className="space-y-3 px-5 py-4">
      {live.loading ? (
        <SkeletonRow />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="grid gap-1">
            {showName && <strong className="text-sm">{name}</strong>}
            <span className="text-sm text-muted-foreground">
              {live.error ? (
                <span role="alert" className="text-danger">
                  {live.error}
                </span>
              ) : live.data && waiting(live.data.state) ? (
                t.servers.compute.states[request?.target === "running" ? "starting" : "stopping"]
              ) : (
                live.data?.state
              )}
            </span>
          </div>
          <Button
            size="icon"
            variant="ghost"
            disabled={live.refreshing}
            aria-label={t.actions.refresh}
            onClick={live.refresh}
          >
            <Icon name="refresh" aria-hidden />
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {live.data && !live.error && (
          <MachinePowerControls
            name={name}
            actions={waiting(live.data.state) ? [] : live.data.actions}
            onPower={change}
          />
        )}
        <Button asChild size="sm" variant="secondary">
          <a href={oblienVmConsoleUrl(vmId)} target="_blank" rel="noreferrer">
            {t.servers.compute.provision.console}
            <Icon name="external-link" aria-hidden />
          </a>
        </Button>
      </div>
    </div>
  );
}
