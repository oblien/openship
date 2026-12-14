import { RegionSelect } from "@/components/ui/RegionSelect";
import { IllustratedEmptyState } from "@/components/ui/IllustratedEmptyState";
import { FormSkeleton, SkeletonRegion, SkeletonRow } from "@/components/ui/Skeleton";
import { type ComponentProps, type ReactNode, useCallback, useState } from "react";
import Link from "next/link";
import { AWS_REGIONS, COMPUTE_PROVIDERS, type VmComputeProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { listComputeMachines } from "@/lib/api/compute-destinations";
import { InfrastructureProviderLogo } from "./InfrastructureProviderLogo";
import { ServerAcquisitionPanel, type ServerAcquisition } from "./ServerAcquisitionPanel";
import { ServerForm } from "./server-form";

type InventoryProps = { credentialId: string; region: string; provider: VmComputeProvider };

export function ComputeMachinePicker({
  credentialId,
  region,
  provider,
  onRegionChange,
  fromAccount,
  initialIntent,
  busy,
  children,
}: InventoryProps & {
  fromAccount?: boolean;
  initialIntent?: ServerAcquisition;
  onRegionChange: (region: string) => void;
  busy: boolean;
  children: (creating: boolean) => ReactNode;
}) {
  const { t } = useI18n();
  const [draftRegion, setDraftRegion] = useState(region);
  const [browsed, setBrowsed] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const inventory = useScopedResource(
    useCallback(
      () => listComputeMachines({ credentialId, region, provider, cursor }),
      [credentialId, region, provider, cursor],
    ),
  );
  const descriptor = COMPUTE_PROVIDERS[provider];
  const nextCursor = inventory.data?.nextCursor;
  const searching = inventory.loading || (inventory.refreshing && !inventory.data?.machines.length);
  const emptyInventory =
    !browsed &&
    !cursor &&
    !nextCursor &&
    !inventory.error &&
    !searching &&
    inventory.data?.machines.length === 0;
  return (
    <ServerAcquisitionPanel
      defaultIntent={initialIntent ?? (emptyInventory ? "create" : "connect")}
      createLabel={t.servers.compute.inventory.create}
      busy={busy}
    >
      {(intent) => (
        <>
          <div hidden={intent !== "create"}>{children(intent === "create")}</div>
          {intent === "connect" && (
            <div className="space-y-3">
              {descriptor.kind === "vm" && descriptor.inventoryScope === "region" && (
                <form
                  className="flex items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setBrowsed(true);
                    setPages([]);
                    if (region === draftRegion) inventory.refresh();
                    else onRegionChange(draftRegion);
                  }}
                >
                  {provider === "aws" ? (
                    <RegionSelect regions={AWS_REGIONS} value={draftRegion} disabled={busy} onChange={setDraftRegion} />
                  ) : (
                    <label className="grid min-w-0 flex-1 gap-1.5 text-sm">
                      {t.servers.providerPicker.region}
                      <Input
                        variant="filled"
                        required
                        maxLength={32}
                        pattern="[a-z0-9\-]+"
                        value={draftRegion}
                        onChange={(e) => setDraftRegion(e.target.value)}
                      />
                    </label>
                  )}
                  <Button type="submit" variant="secondary">
                    {t.servers.compute.inventory.show}
                  </Button>
                </form>
              )}
              {searching && (
                <SkeletonRegion
                  label={t.settings.common.loading}
                  className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-2.5"
                >
                  {[0, 1].map((index) => (
                    <div key={index} className="rounded-xl bg-muted/40 p-3">
                      <SkeletonRow />
                    </div>
                  ))}
                </SkeletonRegion>
              )}
              {inventory.error && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 text-sm text-danger"
                >
                  {inventory.error}
                  <Button variant="secondary" size="sm" onClick={inventory.refresh}>
                    {t.servers.networks.retry}
                  </Button>
                </div>
              )}
              {inventory.data && (
                <>
                  {!searching && !inventory.error && inventory.data.machines.length === 0 && (
                    <IllustratedEmptyState
                      compact
                      illustration="server-management"
                      title={
                        cursor || nextCursor
                          ? t.servers.compute.inventory.emptyPage
                          : t.servers.compute.inventory.empty
                      }
                      description={
                        cursor || nextCursor
                          ? t.servers.compute.inventory.browsePages
                          : descriptor.inventoryScope === "region"
                            ? t.servers.compute.inventory.tryRegion.replace("{region}", region)
                            : t.servers.compute.inventory.tryGroup
                      }
                    />
                  )}
                  <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-2.5">
                    {inventory.data.machines.map((machine) => {
                      const query = new URLSearchParams({
                        provider,
                        credentialId,
                        region: machine.region,
                        machineId: machine.id,
                        ...(fromAccount && { from: "account" }),
                      });
                      return (
                        <Link
                          key={machine.id}
                          href={"/servers/new?" + query}
                          prefetch={false}
                          className="flex min-w-0 items-center gap-3 rounded-xl border border-border/50 px-4 py-3.5 text-start transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <InfrastructureProviderLogo providerId={provider} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium">
                              {machine.name}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {[machine.region, machine.size].filter(Boolean).join(" · ")}
                            </span>
                            {machine.name !== machine.id && (
                              <span
                                dir="ltr"
                                className="block truncate text-start font-mono text-xs text-muted-foreground"
                              >
                                {machine.id}
                              </span>
                            )}
                          </span>
                          <Icon
                            name="chevron-right"
                            className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
                          />
                        </Link>
                      );
                    })}
                  </div>
                </>
              )}
              {(pages.length > 0 || nextCursor) && (
                <div className="flex justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!pages.length}
                    onClick={() => setPages((p) => p.slice(0, -1))}
                  >
                    {t.settings.common.previous}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!nextCursor || pages.includes(nextCursor)}
                    onClick={() => {
                      if (nextCursor) {
                        setBrowsed(true);
                        setPages((p) => [...p, nextCursor]);
                      }
                    }}
                  >
                    {t.settings.common.next}
                  </Button>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </ServerAcquisitionPanel>
  );
}

/** A reload re-resolves the selected machine with the active organization’s connection. */
export function DiscoveredServerForm({
  credentialId,
  region,
  provider,
  machineId,
  onSaved,
}: InventoryProps & {
  machineId: string;
  onSaved: ComponentProps<typeof ServerForm>["onSaved"];
}) {
  const { t } = useI18n();
  const inventory = useScopedResource(
    useCallback(
      () => listComputeMachines({ credentialId, region, provider, machineId }),
      [credentialId, region, provider, machineId],
    ),
  );
  if (inventory.loading) {
    return (
      <FormSkeleton
        label={t.settings.common.loading}
        fields={3}
        className="rounded-2xl bg-card p-5"
      />
    );
  }
  const machine = inventory.data?.machines.find((row) => row.id === machineId);
  if (!machine || inventory.error)
    return (
      <div role="alert" className="space-y-2 rounded-2xl bg-card p-5 text-sm">
        <p>{inventory.error ?? t.servers.compute.inventory.unavailable}</p>
        <Button size="sm" variant="secondary" onClick={inventory.refresh}>
          {t.servers.networks.retry}
        </Button>
      </div>
    );
  return (
    <ServerForm
      key={machine.id}
      defaults={machine}
      sourceMachine={{ credentialId, provider, region, machineId }}
      onSaved={onSaved}
    />
  );
}
