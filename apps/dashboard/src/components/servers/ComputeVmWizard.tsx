import { RegionSelect } from "@/components/ui/RegionSelect";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  AWS_REGIONS,
  DEFAULT_VM_DISK_GIB,
  VM_DISK_GIB,
  COMPUTE_PROVIDERS,
  formatCpuCores,
  type VmComputeProvider,
} from "@repo/core";
import type { ComputeDestinationCreateInput } from "@repo/contracts";
import { Icon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { estimateComputeDestination } from "@/lib/api/compute-destinations";
import { CatalogSizePicker, useSizeCatalog, CUSTOM_MACHINE_SIZE } from "./ComputeSizePicker";

import { ComputePriceReview } from "./ComputePriceReview";
import { WizardSteps } from "@/components/ui/WizardSteps";
import { MachineResourceLogo } from "./MachineResourceLogo";

export type DestinationConfiguration = Pick<
  ComputeDestinationCreateInput,
  "name" | "region" | "size" | "diskGiB"
>;

export function ComputeVmWizard({
  rail,
  provider,
  credentialId,
  accountName,
  initialRegion,
  busy,
  error,
  recovery,
  onCreate,
}: {
  rail: HTMLDivElement | null;
  provider: VmComputeProvider;
  credentialId: string;
  accountName: string;
  initialRegion: string;
  busy: boolean;
  error: string | null;
  recovery?: ReactNode;
  onCreate: (config: DestinationConfiguration) => Promise<void>;
}) {
  const { t } = useI18n();
  const copy = t.servers.compute;
  const descriptor = COMPUTE_PROVIDERS[provider];
  const [step, setStep] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    if (previousStep.current !== step) heading.current?.focus();
    previousStep.current = step;
  }, [step]);
  const [name, setName] = useState("");
  const [region, setRegion] = useState(initialRegion);
  const [choice, setChoice] = useState<string>();
  const [customId, setCustomId] = useState("");
  const [disk, setDisk] = useState(String(DEFAULT_VM_DISK_GIB));
  const catalogRegion = step > 0 ? region : undefined;
  const catalog = useSizeCatalog(provider, credentialId, catalogRegion);
  const sizes = catalog.data ?? [];
  const defaultSize = sizes.find((item) => item.id === descriptor.size) ?? sizes[0];
  const selection = choice ?? defaultSize?.id ?? CUSTOM_MACHINE_SIZE;
  const size = sizes.find((item) => item.id === selection);
  const sizeId = selection === CUSTOM_MACHINE_SIZE ? customId.trim() : size?.id;
  const validSize = !!sizeId;
  const diskGiB = Number(disk);
  const validDisk =
    Number.isInteger(diskGiB) && diskGiB >= VM_DISK_GIB.minimum && diskGiB <= VM_DISK_GIB.maximum;
  function changeRegion(value: string) {
    setChoice(undefined);
    setRegion(value);
  }
  const validDetails = !!name.trim() && /^[a-z0-9-]{1,32}$/.test(region);
  const ready = validDetails && validSize && validDisk && !catalog.loading && !catalog.refreshing;
  const calculator = "pricingCalculator" in descriptor ? descriptor.pricingCalculator : undefined;
  const reviewSize = step === 2 && ready && !calculator ? sizeId : undefined;
  const estimate = useScopedResource(
    useCallback(
      () =>
        reviewSize
          ? estimateComputeDestination({
              provider,
              credentialId,
              region,
              size: reviewSize,
              diskGiB,
            })
          : Promise.resolve(null),
      [provider, credentialId, region, reviewSize, diskGiB],
    ),
  );
  const waitingForPrice = !calculator && step === 2 && (estimate.loading || estimate.refreshing);
  const createLabel = calculator || estimate.error ? copy.pricing.createUnquoted : copy.inventory.create;
  const fieldId = useId();
  const formId = useId();
  const steps = [copy.vmDetails, t.billing.custom.configuration, t.servers.networks.stepReview];
  const specs = (vm: { vcpus: number; memoryGiB: number }) =>
    formatCpuCores(vm.vcpus) + " · " + vm.memoryGiB + " GiB " + t.servers.overview.memory;
  const stepSummaries = [
    [name.trim(), region].filter(Boolean).join(" · "),
    step > 0 && sizeId
      ? [sizeId, validDisk && diskGiB + " GiB " + t.servers.overview.disk]
          .filter(Boolean)
          .join(" · ")
      : null,
  ];
  return (
    <>
      <form
        id={formId}
        className="min-w-0 space-y-5"
        aria-label={copy.inventory.create}
        onSubmit={(event) => {
          event.preventDefault();
          if (!rail || busy || waitingForPrice || !validDetails) return;
          if (step === 0) setStep(1);
          else if (ready && sizeId) {
            if (step === 1) setStep(2);
            else void onCreate({ name: name.trim(), region, size: sizeId, diskGiB });
          }
        }}
      >
        <h3
          ref={heading}
          tabIndex={-1}
          className="scroll-mt-6 text-base font-semibold outline-none"
        >
          {steps[step]}
        </h3>
        {step === 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm">
              {copy.name}
              <Input
                variant="filled"
                required
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {provider === "aws" ? (
              <RegionSelect regions={AWS_REGIONS} value={region} disabled={busy} onChange={changeRegion} />
            ) : (
              <label className="grid gap-1.5 text-sm">
                {t.servers.providerPicker.region}
                <Input
                  variant="filled"
                  required
                  maxLength={32}
                  pattern="[a-z0-9\-]+"
                  value={region}
                  onChange={(e) => changeRegion(e.target.value)}
                />
              </label>
            )}
          </div>
        )}
        {step === 1 && (
          <div className="space-y-4">
            <CatalogSizePicker
              catalog={catalog}
              provider={provider}
              region={region}
              value={selection}
              customId={customId}
              onSelect={(id, custom) => {
                setChoice(id);
                setCustomId(custom);
              }}
            />
            <div className="flex flex-wrap items-center justify-between gap-3 px-1">
              <label htmlFor={fieldId} className="flex items-center gap-2 text-sm font-medium">
                <Icon name="hard-drive" aria-hidden className="size-4 text-muted-foreground" />
                {t.servers.overview.disk}
              </label>
              <div className="relative w-32 max-w-full">
                <Input
                  id={fieldId}
                  aria-label={copy.disk}
                  variant="filled"
                  type="number"
                  min={VM_DISK_GIB.minimum}
                  max={VM_DISK_GIB.maximum}
                  required
                  value={disk}
                  className="pe-12 tabular-nums"
                  onChange={(e) => setDisk(e.target.value)}
                />
                <span className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
                  GiB
                </span>
              </div>
            </div>
          </div>
        )}
        {step === 2 && (
          <div className="space-y-3">
            <div className="flex items-center gap-3 px-1">
              <MachineResourceLogo provider={provider} sizeId={sizeId} className="size-8" />
              <div className="min-w-0">
                <bdi className="block break-words font-medium">{sizeId}</bdi>
                {size && <span className="text-xs text-muted-foreground">{specs(size)}</span>}
              </div>
            </div>
            <ComputePriceReview
              estimate={estimate.data}
              pending={waitingForPrice}
              calculator={calculator}
              retry={estimate.refresh}
            />
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
            {error && recovery}
          </div>
        )}
      </form>
      {rail &&
        createPortal(
          <Card className="border-border/50 shadow-none">
            <header className="space-y-1 px-5 py-4">
              <h2 className="text-[15px] font-semibold">{copy.inventory.create}</h2>
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon name="key" className="size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{accountName}</span>
              </p>
            </header>
            <WizardSteps
              label={copy.inventory.create}
              steps={steps}
              current={step}
              disabled={busy}
              onBackTo={setStep}
              summaries={stepSummaries}
            />
            <div className="flex items-center gap-2 border-t border-border/50 p-4">
              {step > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setStep(step - 1)}
                >
                  <Icon name="arrow-left" className="rtl:rotate-180" />
                  {t.settings.common.back}
                </Button>
              )}
              <Button
                type="submit"
                form={formId}
                className="min-w-0 flex-1"
                size="sm"
                disabled={busy || waitingForPrice || !(step === 0 ? validDetails : ready)}
              >
                {busy && <Icon name="spinner" className="size-4 animate-spin" />}
                {step === 2 ? createLabel : step === 1 ? steps[2] : t.settings.common.next}
                {step < 2 && <Icon name="arrow-right" className="rtl:rotate-180" />}
              </Button>
            </div>
          </Card>,
          rail,
        )}
    </>
  );
}
