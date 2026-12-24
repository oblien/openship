import { useCallback, useId, useMemo, useState } from "react";
import type { ComputeMachineSize } from "@repo/contracts";
import { COMPUTE_PROVIDERS, formatCpuCores, type VmComputeProvider } from "@repo/core";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Modal } from "@/components/ui/Modal";
import { HintPopover } from "@/components/ui/HintPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CustomSelect } from "@/components/ui/CustomSelect";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { MachineResourceLogo } from "./MachineResourceLogo";
import { computePriceFormats, estimatedMonthlyHours, monthlyCost } from "./compute-pricing";
import { InfrastructureProviderLogo } from "./InfrastructureProviderLogo";
import {
  machineSizeWorkload,
  sizeWorkloads,
  workloadIcons,
  type SizeWorkload,
} from "./machine-size-workloads";

import { SkeletonRegion, SkeletonRow } from "@/components/ui/Skeleton";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { listComputeSizes } from "@/lib/api/compute-destinations";

export const CUSTOM_MACHINE_SIZE = ":custom";

type PickerSize = ComputeMachineSize & { label?: string; diskGB?: number; perMinuteUsd?: number };
interface PickerProps {
  build?: { label: string; environment: string; hint?: string };
  provider: VmComputeProvider;
  region: string;
  sizes: readonly PickerSize[];
  value: string;
  customId?: string;
  onSelect: (value: string, customId: string) => void;
  placeholder?: string;
  unavailable?: boolean;
}

export function useSizeCatalog(
  provider: VmComputeProvider,
  credentialId: string,
  catalogRegion?: string,
) {
  return useScopedResource(
    useCallback(
      () =>
        catalogRegion
          ? listComputeSizes({ provider, credentialId, region: catalogRegion })
          : Promise.resolve(null),
      [provider, credentialId, catalogRegion],
    ),
  );
}

export function CatalogSizePicker({
  catalog,
  ...props
}: Omit<PickerProps, "sizes" | "unavailable" | "placeholder"> & {
  catalog: ReturnType<typeof useSizeCatalog>;
}) {
  const { t } = useI18n();
  const sizes = catalog.data ?? [];
  if (catalog.loading)
    return (
      <SkeletonRegion label={t.settings.common.loading} className="rounded-xl bg-muted/40 p-4">
        <SkeletonRow />
      </SkeletonRegion>
    );
  return (
    <div className="space-y-2">
      <ComputeSizePicker
        {...props}
        sizes={sizes}
        unavailable={!!catalog.error && !sizes.length}
        placeholder={COMPUTE_PROVIDERS[props.provider].size}
      />
      {catalog.error && (
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <Icon name="info" aria-hidden className="size-3.5 shrink-0" />
          <p role="status" className="min-w-0 flex-1">
            {catalog.error}
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={catalog.refreshing}
            onClick={catalog.refresh}
            aria-label={t.servers.networks.retry}
            title={t.servers.networks.retry}
          >
            <Icon name="refresh" className={catalog.refreshing ? "motion-safe:animate-spin" : ""} />
          </Button>
        </div>
      )}
    </div>
  );
}

export function ComputeSizePicker(props: PickerProps) {
  const { t, locale } = useI18n();
  const prices = useMemo(() => computePriceFormats(locale), [locale]);
  const copy = t.servers.compute;
  const [open, setOpen] = useState(false);
  const fieldId = useId();
  const size = props.sizes.find((item) => item.id === props.value);
  const sizeId =
    size?.id || (props.value === CUSTOM_MACHINE_SIZE ? props.customId?.trim() : undefined);
  const title = size?.label || sizeId || copy.chooseSize;
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <span id={fieldId + "-label"} className="text-sm font-medium">
          {props.build?.label ?? copy.size}
        </span>
        {props.build?.hint && (
          <HintPopover label="" ariaLabel={props.build.label + " info"}>
            {props.build.hint}
          </HintPopover>
        )}
      </div>
      <button
        type="button"
        aria-labelledby={fieldId + "-label " + fieldId + "-current"}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-3 rounded-xl bg-background px-3.5 py-3 text-start transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted/65 text-muted-foreground">
          {props.build ? (
            <Icon name="cpu" className="size-5" aria-hidden />
          ) : (
            <MachineResourceLogo provider={props.provider} sizeId={sizeId} className="size-8" />
          )}
        </span>
        <span id={fieldId + "-current"} className="min-w-0 flex-1">
          <bdi className="block truncate text-sm font-medium">{title}</bdi>
          {size && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {formatCpuCores(size.vcpus)} · {size.memoryGiB} GiB
              {size.diskGB != null && ` · ${size.diskGB} GB disk`}
              {size.perMinuteUsd != null && ` · ${prices.hourly.format(size.perMinuteUsd)}/min`}
            </span>
          )}
          {size?.hourlyPriceUsd !== undefined && (
            <span className="block text-xs tabular-nums text-muted-foreground">
              <bdi>
                {prices.hourly.format(size.hourlyPriceUsd)}
                {copy.pricing.hour}
              </bdi>
              {" · "}
              <bdi>
                {prices.monthly.format(monthlyCost(size.hourlyPriceUsd))}
                {t.billing.managementPlans.perMonth}
              </bdi>
            </span>
          )}
        </span>
        <Icon
          name="chevrons-up-down"
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      </button>
      {open && <SizeDialog {...props} onClose={() => setOpen(false)} />}
    </div>
  );
}

function SizeDialog({
  provider,
  region,
  sizes,
  value,
  customId = "",
  build,
  onSelect,
  placeholder,
  unavailable,
  onClose,
}: PickerProps & { onClose(): void }) {
  const { t, locale } = useI18n();
  const copy = t.servers.compute;
  const labels = copy.sizeWorkloads;
  const group = useId();
  const { dialog, onKeyDown } = useDialogFocus(onClose);
  const [draft, setDraft] = useState(value);
  const [custom, setCustom] = useState(customId);
  const [query, setQuery] = useState("");
  const [workload, setWorkload] = useState<SizeWorkload>("all");

  const catalog = useMemo(() => {
    const rows = sizes.map((size) => ({ size, workload: machineSizeWorkload(provider, size.id) }));
    const current = rows.findIndex(({ size }) => size.id === value);
    if (current > 0) rows.unshift(...rows.splice(current, 1));
    return rows;
  }, [provider, sizes, value]);
  const hasPrices =
    !!build || provider === "aws" || sizes.some((size) => size.hourlyPriceUsd !== undefined);
  const columns =
    "grid items-center gap-2 px-3 sm:px-4 " +
    (hasPrices
      ? "grid-cols-[minmax(0,1fr)_auto_auto] sm:grid-cols-[minmax(0,1fr)_4rem_4rem_6rem_7rem]"
      : "grid-cols-[minmax(0,1fr)_3.75rem_3.75rem] sm:grid-cols-[minmax(0,1fr)_5rem_5rem]");
  const specColumn = hasPrices ? "hidden sm:block" : "";
  const prices = useMemo(() => computePriceFormats(locale), [locale]);
  const month = t.billing.managementPlans.perMonth;
  const present = useMemo(
    () => new Set<SizeWorkload>(catalog.map((row) => row.workload)),
    [catalog],
  );
  const options = sizeWorkloads
    .filter((key) => key === "all" || present.has(key))
    .map((key) => ({
      value: key,
      label: labels[key],
      icon: <Icon name={workloadIcons[key]} className="size-4" aria-hidden />,
    }));
  const term = query.trim().toLowerCase();
  const visible = catalog.filter(({ size, workload: category }) => {
    if (workload !== "all" && workload !== category) return false;
    if (!term) return true;
    const searchable = [
      size.id,
      size.label,
      size.diskGB && size.diskGB + " GB",
      formatCpuCores(size.vcpus),
      size.memoryGiB + " GiB",
      labels[category],
    ];
    return searchable.join(" ").toLowerCase().includes(term);
  });
  const customMode = !build && draft === CUSTOM_MACHINE_SIZE;
  const selected = sizes.find((size) => size.id === draft);
  const chosen = customMode ? custom.trim() : (selected?.label ?? selected?.id);
  const canApply = !!chosen && (!customMode || /^[a-zA-Z0-9._-]{1,64}$/.test(chosen));

  function radio(id: string) {
    return (
      <input
        type="radio"
        name={group}
        value={id}
        checked={draft === id}
        onChange={() => setDraft(id)}
        className="size-3.5 shrink-0 appearance-none rounded-full border border-muted-foreground/60 checked:border-[4px] checked:border-foreground checked:bg-background focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      />
    );
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      showCloseButton={false}
      width="min(48rem, calc(100vw - 2rem))"
      maxWidth="calc(100vw - 2rem)"
      height={sizes.length > 6 ? "min(36rem, calc(100dvh - 2rem))" : undefined}
      maxHeight="calc(100dvh - 2rem)"
      overflow="hidden"
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={group + "-title"}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="flex min-h-0 flex-1 flex-col outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border/50 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <InfrastructureProviderLogo providerId={provider} large />
            <div className="min-w-0">
              <h2 id={group + "-title"} className="text-lg font-medium">
                {build?.label ?? copy.size}
              </h2>
              <p className="truncate text-xs text-muted-foreground">
                {build?.environment ?? COMPUTE_PROVIDERS[provider].label} · <bdi>{region}</bdi>
              </p>
              {hasPrices && !build && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {copy.pricing.pickerBasis.replace(
                    "{hours}",
                    estimatedMonthlyHours.toLocaleString(locale),
                  )}
                </p>
              )}
            </div>
          </div>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={t.settings.common.close}
            onClick={onClose}
          >
            <Icon name="close" aria-hidden />
          </Button>
        </header>
        {sizes.length > 0 && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 p-3 sm:px-5">
            <div className="relative min-w-36 flex-1">
              <Icon
                name="search"
                className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                type="search"
                variant="filled"
                aria-label={copy.searchSizes}
                placeholder={copy.searchSizes}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-10 ps-9"
              />
            </div>
            {!build && options.length > 2 && (
              <CustomSelect<SizeWorkload>
                value={workload}
                options={options}
                onChange={setWorkload}
                searchable={false}
                variant="filled"
                aria-label={labels.label}
                className="max-w-full"
                triggerClassName="h-10"
              />
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {!unavailable && (
            <fieldset className="min-w-0">
              <legend className="sr-only">{build?.label ?? copy.size}</legend>
              <div
                aria-hidden
                className={
                  columns +
                  " sticky top-0 z-[1] border-y border-border/50 bg-background py-2 text-xs text-muted-foreground"
                }
              >
                <span>
                  {build?.label ?? copy.size}
                  <span className="ms-2 tabular-nums">{visible.length.toLocaleString(locale)}</span>
                </span>
                <span className={specColumn}>{t.servers.overview.cpu}</span>
                <span className={specColumn}>{t.servers.overview.memory}</span>
                {hasPrices && (
                  <>
                    <span className="text-end">
                      {build ? t.servers.overview.disk : "USD" + copy.pricing.hour}
                    </span>
                    <span className="text-end">{build ? "USD/min" : "USD" + month}</span>
                  </>
                )}
              </div>
              {visible.map(({ size }) => (
                <label
                  key={size.id}
                  className={
                    columns +
                    " cursor-pointer border-b border-border/40 py-2.5 text-sm hover:bg-muted/50 has-checked:bg-primary/5"
                  }
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {radio(size.id)}
                    {build ? (
                      <Icon
                        name="cpu"
                        className="size-5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    ) : (
                      <MachineResourceLogo
                        provider={provider}
                        sizeId={size.id}
                        className="size-7 sm:size-8"
                      />
                    )}
                    <span className="min-w-0">
                      <bdi className="font-medium [overflow-wrap:anywhere]">{size.id}</bdi>
                      {hasPrices && (
                        <span className="block text-xs tabular-nums text-muted-foreground sm:hidden">
                          {formatCpuCores(size.vcpus)} · {size.memoryGiB} GiB
                        </span>
                      )}
                    </span>
                  </span>
                  <span className={specColumn + " text-xs tabular-nums text-muted-foreground"}>
                    {formatCpuCores(size.vcpus)}
                  </span>
                  <span className={specColumn + " text-xs tabular-nums text-muted-foreground"}>
                    {size.memoryGiB} GiB
                  </span>
                  {build ? (
                    <>
                      <bdi className="text-end text-xs tabular-nums">{size.diskGB} GB</bdi>
                      <bdi className="text-end text-xs tabular-nums">
                        {size.perMinuteUsd == null ? "—" : prices.hourly.format(size.perMinuteUsd)}
                      </bdi>
                    </>
                  ) : (
                    hasPrices &&
                    (size.hourlyPriceUsd === undefined ? (
                      <span className="col-span-2 text-end text-xs text-muted-foreground">
                        <span aria-hidden>—</span>
                        <span className="sr-only">{copy.pricing.unavailable}</span>
                      </span>
                    ) : (
                      <>
                        <bdi className="text-end text-xs tabular-nums">
                          {prices.hourly.format(size.hourlyPriceUsd)}
                          <span className="sr-only">{copy.pricing.hour}</span>
                        </bdi>
                        <bdi className="text-end text-xs tabular-nums">
                          {prices.monthly.format(monthlyCost(size.hourlyPriceUsd))}
                          <span className="sr-only">{month}</span>
                        </bdi>
                      </>
                    ))
                  )}
                </label>
              ))}
              {!visible.length && (
                <p role="status" className="p-4 text-sm text-muted-foreground">
                  {sizes.length ? copy.noMatchingSizes : copy.noRegionalSizes}
                </p>
              )}
            </fieldset>
          )}
        </div>
        {!build && (
          <div className="shrink-0 space-y-2 border-t border-border/50 px-4 py-2.5 sm:px-5">
            <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm">
              {radio(CUSTOM_MACHINE_SIZE)}
              {copy.customSize}
            </label>
            {customMode && (
              <Input
                variant="filled"
                aria-label={copy.customSize}
                dir="ltr"
                maxLength={64}
                placeholder={placeholder}
                value={custom}
                onChange={(event) => setCustom(event.target.value)}
              />
            )}
          </div>
        )}
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/50 px-4 py-3 sm:px-5">
          {chosen && (
            <div className="me-auto min-w-0 max-w-full text-xs text-muted-foreground">
              {labels.selected}{" "}
              <bdi className="ms-1 font-medium text-foreground [overflow-wrap:anywhere]">
                {chosen}
              </bdi>
            </div>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t.settings.common.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canApply}
            onClick={() => {
              onSelect(draft, custom.trim());
              onClose();
            }}
          >
            {copy.chooseSize}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
