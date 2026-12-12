"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import {
  WORKER_BUNDLE_LIMITS,
  COMPUTE_PROVIDERS,
  providesVirtualMachines,
  vmPowerActions,
  type VmComputeProvider,
  type ComputePortRule,
} from "@repo/core";
import type { ComputeDestinationSummary, WorkerBundle } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { VmProvisioning, VmProvisionSummary } from "@/components/servers/VmProvisioning";
import { ServerSetupColumns } from "@/components/servers/ServerSetupColumns";
import { accountResourceHref } from "@/lib/integration-navigation";
import { Button } from "@/components/ui/button";
import { FormSkeleton } from "@/components/ui/Skeleton";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { useI18n } from "@/components/i18n-provider";
import { useScopedResource, useScopedMutation } from "@/hooks/use-scoped-resource";
import { useManagementPlanPrompt } from "@/components/billing/useManagementPlanPrompt";
import { changeComputeDestination, getComputeMachine } from "@/lib/api/compute-destinations";

import {
  CatalogSizePicker,
  CUSTOM_MACHINE_SIZE,
  useSizeCatalog,
} from "@/components/servers/ComputeSizePicker";
import { ResourceDeletion } from "./ResourceDeletion";
import { MachinePowerControls } from "./MachinePowerControls";
import { ProviderActionDialog } from "./ProviderActionDialog";
import DropdownMenu from "@/components/ui/DropdownMenu";

function ResizePicker({
  provider,
  credentialId,
  region,
  size,
  onChange,
}: {
  provider: VmComputeProvider;
  credentialId: string;
  region: string;
  size: string;
  onChange(size: string): void;
}) {
  const catalog = useSizeCatalog(provider, credentialId, region);
  return (
    <CatalogSizePicker
      provider={provider}
      region={region}
      catalog={catalog}
      value={catalog.data?.some((option) => option.id === size) ? size : CUSTOM_MACHINE_SIZE}
      customId={size}
      onSelect={(value, custom) => onChange(value === CUSTOM_MACHINE_SIZE ? custom : value)}
    />
  );
}

async function readAsset(file: File) {
  const base64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return {
    path: "/" + (file.webkitRelativePath?.split("/").slice(1).join("/") || file.name),
    contentType: file.type || "application/octet-stream",
    base64,
  };
}
export function ComputeDestinationSettings({
  row,
  refresh,
  deletionAccepted,
  confirmDelete = false,
}: {
  row: ComputeDestinationSummary;
  refresh: () => void;
  deletionAccepted: (row: ComputeDestinationSummary) => void;
  confirmDelete?: boolean;
}) {
  const { t } = useI18n(),
    copy = t.servers.compute;
  const plan = useManagementPlanPrompt();
  const mutation = useScopedMutation(plan.onRefusal);
  const [editedSize, setSize] = useState<string>();
  const [ports, setPorts] = useState<ComputePortRule[]>(row.ports);
  const [refreshIp, setRefreshIp] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(confirmDelete);
  const [module, setModule] = useState<File>();
  const [files, setFiles] = useState<File[]>([]);
  const [hostname, setHostname] = useState("");
  const [zoneId, setZoneId] = useState("");
  const ref = { destinationId: row.id, revision: row.revision };
  async function run(fn: () => Promise<ComputeDestinationSummary>) {
    if (await mutation.execute(fn)) refresh();
  }
  const ready = row.state === "ready";
  const worker = COMPUTE_PROVIDERS[row.provider].kind === "worker";
  const readLive =
    !worker && (ready || (row.state === "failed" && !!row.serverId && !row.deleting));
  const live = useScopedResource(
    useCallback(
      () => (readLive ? getComputeMachine(row.id) : Promise.resolve(null)),
      [readLive, row.id],
    ),
  );
  const size = editedSize ?? live.data?.machine?.size ?? "";
  const canDelete = row.canRemove ?? (!row.deleting && (ready || row.state === "failed"));
  const deleteLabel = worker
    ? t.servers.accountInventory.deleteWorker
    : t.servers.accountInventory.deleteAt.replace(
        "{provider}",
        COMPUTE_PROVIDERS[row.provider].label,
      );
  async function publish() {
    if (
      files.length > WORKER_BUNDLE_LIMITS.files ||
      (module?.size ?? 0) + files.reduce((n, f) => n + f.size, 0) > WORKER_BUNDLE_LIMITS.bytes
    )
      throw new Error(copy.bundleLimit);
    const bundle: WorkerBundle = {
      module: await module?.text(),
      assets: await Promise.all(files.map(readAsset)),
    };
    return changeComputeDestination("publishComputeWorker", { ...ref, bundle });
  }
  const provisionStep =
    !worker && (row.state === "creating" || row.state === "failed") ? row.provisionStep : undefined;
  const deleting = row.state === "deleting" || (row.deleting && row.state === "failed");
  const content = deleting ? (
    <ResourceDeletion
      row={row}
      busy={mutation.busy}
      error={mutation.error}
      retry={async () => {
        const accepted = await mutation.execute(() => changeComputeDestination("retryComputeDestination", ref));
        if (accepted) deletionAccepted(accepted);
      }}
    />
  ) : (
    <section className="min-w-0 space-y-5 rounded-2xl bg-card p-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-muted text-muted-foreground">
            <Icon name={worker ? "cloud" : "server"} className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h2 className="break-words text-lg font-semibold">{row.name}</h2>
            <p className="text-sm text-muted-foreground">
              {row.state === "creating" && provisionStep
                ? copy.provision[provisionStep]
                : ready && readLive
                  ? t.servers.accountInventory.managed
                  : copy.states[row.state]}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {row.serverId && (
            <Button asChild size="sm">
              <Link href={"/servers/" + row.serverId}>
                {copy.open}
                <Icon name="arrow-right" aria-hidden />
              </Link>
            </Button>
          )}
          {canDelete && (
            <DropdownMenu
              triggerLabel={t.actions.title}
              actions={[
                {
                  id: "remove",
                  label: deleteLabel,
                  icon: <Icon name="trash" className="size-4" />,
                  variant: "danger",
                  onClick: () => setRemoving(true),
                },
              ]}
            />
          )}
        </div>
      </header>
      {canDelete && removing && (
        <ProviderActionDialog
          name={row.name}
          label={deleteLabel}
          description={
            worker ? t.servers.accountInventory.workerWarning : t.servers.accountInventory.vmWarning
          }
          destructive
          requireName
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            deletionAccepted(await changeComputeDestination("removeComputeDestination", ref));
          }}
        />
      )}
      {provisionStep && <VmProvisioning row={{ ...row, provisionStep }} />}
      {row.url && (
        <a
          className="block break-all text-sm underline"
          href={row.url}
          target="_blank"
          rel="noreferrer"
        >
          {row.url}
        </a>
      )}
      {row.error && !provisionStep && (
        <p role="status" className="text-sm text-danger">
          {row.error}
        </p>
      )}
      {row.state === "failed" && provisionStep === "rolling_back" && row.credentialId && (
        <Button asChild size="sm">
          <Link
            href={
              accountResourceHref(row.provider, row.credentialId) +
              "&intent=create&region=" +
              encodeURIComponent(row.region)
            }
          >
            {copy.inventory.create}
          </Link>
        </Button>
      )}
      {row.state === "failed" &&
        provisionStep !== "rolling_back" &&
        provisionStep !== "cleanup_required" && (
          <Button
            disabled={mutation.busy}
            onClick={() => void run(() => changeComputeDestination("retryComputeDestination", ref))}
          >
            {t.servers.networks.retry}
          </Button>
        )}
      {readLive && live.loading && <FormSkeleton fields={2} label={t.settings.common.loading} />}
      {readLive && live.data?.machine && !live.error && providesVirtualMachines(row.provider) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-4">
          <MachinePowerControls
            deallocate={row.provider === "azure"}
            name={row.name}
            actions={vmPowerActions(row.provider, live.data.machine.state)}
            onPower={async (power) => {
              await changeComputeDestination("setComputePower", { ...ref, power });
              refresh();
            }}
          />
          {live.data.machine.state === "running" && (
            <Button
              size="sm"
              variant="secondary"
              aria-expanded={editing}
              onClick={() => setEditing((value) => !value)}
            >
              <Icon name="sliders" aria-hidden />
              {t.dashboard.nav.settings}
            </Button>
          )}
        </div>
      )}
      {readLive &&
        editing &&
        live.data?.machine?.state === "running" &&
        !live.error &&
        providesVirtualMachines(row.provider) &&
        row.credentialId && (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() =>
                changeComputeDestination("resizeComputeDestination", {
                  ...ref,
                  size,
                  ports,
                  refreshManagementIp: refreshIp,
                }),
              );
            }}
          >
            <ResizePicker
              provider={row.provider}
              credentialId={row.credentialId}
              region={row.region}
              size={size}
              onChange={setSize}
            />
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium">{copy.ports}</legend>
              {ports.map((p, i) => (
                <div key={i} className="grid grid-cols-2 items-center gap-2 sm:grid-cols-4">
                  <CustomSelect
                    variant="filled"
                    triggerClassName="bg-muted/60 hover:bg-muted"
                    aria-label={copy.protocol}
                    value={p.protocol}
                    options={[
                      { value: "tcp", label: "TCP" },
                      { value: "udp", label: "UDP" },
                    ]}
                    onChange={(protocol) =>
                      setPorts(ports.map((v, k) => (k === i ? { ...v, protocol } : v)))
                    }
                  />
                  <Input
                    variant="filled"
                    aria-label={copy.port}
                    type="number"
                    required
                    min={1}
                    max={65535}
                    value={p.port}
                    onChange={(e) =>
                      setPorts(
                        ports.map((v, k) => (k === i ? { ...v, port: e.target.valueAsNumber } : v)),
                      )
                    }
                  />
                  <Input
                    variant="filled"
                    aria-label={copy.source}
                    placeholder="192.0.2.1/32"
                    required
                    value={p.source}
                    onChange={(e) =>
                      setPorts(
                        ports.map((v, k) => (k === i ? { ...v, source: e.target.value } : v)),
                      )
                    }
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setPorts(ports.filter((_, k) => k !== i))}
                  >
                    {t.servers.ports.remove}
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={ports.length >= 25}
                onClick={() => setPorts([...ports, { protocol: "tcp", port: 5432, source: "" }])}
              >
                {copy.addPort}
              </Button>
            </fieldset>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={refreshIp}
                onChange={(e) => setRefreshIp(e.target.checked)}
              />
              {copy.refreshIp}
            </label>
            <p className="text-sm text-muted-foreground">{copy.resizeHint}</p>
            <Button
              disabled={
                mutation.busy ||
                !size ||
                (!refreshIp &&
                  size === live.data.machine.size &&
                  JSON.stringify(ports) === JSON.stringify(row.ports))
              }
              type="submit"
            >
              {copy.apply}
            </Button>
          </form>
        )}
      {row.canPublish && (
        <>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void run(publish);
            }}
          >
            <label className="grid gap-2 text-sm">
              {copy.module}
              <Input
                variant="filled"
                type="file"
                accept=".js,.mjs"
                onChange={(e) => setModule(e.target.files?.[0])}
              />
            </label>
            <label className="grid gap-2 text-sm">
              {copy.assets}
              <Input
                variant="filled"
                type="file"
                multiple
                {...{ webkitdirectory: "" }}
                onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
              />
            </label>
            <Button type="submit" disabled={mutation.busy || (!files.length && !module)}>
              {copy.publish}
            </Button>
          </form>
          {row.url && (
            <form className="space-y-3 border-t pt-4" onSubmit={(e) => e.preventDefault()}>
              {row.domains.map((d) => (
                <p key={d} className="text-sm">
                  {d}
                </p>
              ))}
              <label className="grid gap-1.5 text-sm">
                {copy.hostname}
                <Input
                  variant="filled"
                  placeholder="app.example.com"
                  value={hostname}
                  onChange={(e) => setHostname(e.target.value.trim().toLowerCase())}
                />
              </label>
              <label className="grid gap-1.5 text-sm">
                {copy.zone}
                <Input
                  variant="filled"
                  value={zoneId}
                  onChange={(e) => setZoneId(e.target.value.trim())}
                />
              </label>
              <Button
                type="button"
                disabled={mutation.busy || !hostname || !zoneId}
                onClick={() =>
                  void run(() =>
                    changeComputeDestination("setComputeWorkerDomain", {
                      ...ref,
                      hostname,
                      zoneId,
                      enabled: !row.domains.includes(hostname),
                    }),
                  )
                }
              >
                {row.domains.includes(hostname) ? copy.detach : copy.attach}
              </Button>
            </form>
          )}
        </>
      )}
      {mutation.error && (
        <p role="alert" className="text-sm text-danger">
          {mutation.error}
        </p>
      )}
    </section>
  );
  return (
    <ServerSetupColumns
      sidebar={<VmProvisionSummary row={row} live={readLive ? live : undefined} />}
    >
      {plan.dialog}
      {content}
    </ServerSetupColumns>
  );
}
