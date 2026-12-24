"use client";

import { useCallback, useId, useState } from "react";
import {
  awsComposePublic,
  CLOUD_ACCOUNTS,
  COMPUTE_PROVIDERS,
  DEFAULT_VM_DISK_GIB,
  estimateAwsCompose,
  type AwsComposeOptions,
  type AwsReleaseDestination,
  type CloudAccountProvider,
  type HostingKind,
} from "@repo/core";
import { AwsComposeSummary } from "@/components/import-project/aws/AwsComposeSummary";
import { AwsComposeTopology } from "@/components/import-project/aws/AwsComposeTopology";
import { AppLogo } from "@/components/AppLogo";
import { Tabs } from "@/components/ui/Tabs";
import { useI18n } from "@/components/i18n-provider";
import { AccountSummary } from "@/components/credentials/AccountIdentity";
import { credentialsApi, type Credential } from "@/lib/api/credentials";
import { ComputePriceReview } from "@/components/servers/ComputePriceReview";
import { Checkbox } from "@/components/ui/Checkbox";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { estimateComputeDestination, getReleasePricing } from "@/lib/api/compute-destinations";
import { useScopedResource } from "@/hooks/use-scoped-resource";
import { Button } from "@/components/ui/button";
import { Icon } from "@repo/ui/icons";
import { RangeInput } from "@/components/ui/RangeInput";
import { SkeletonBlock } from "@/components/ui/Skeleton";

export function useReleasePricing(
  provider?: CloudAccountProvider,
  kind?: HostingKind,
  region?: string,
) {
  const fetchPricing = useCallback(async () => {
    if (!provider || !kind || !region) return null;
    return getReleasePricing({ provider, kind, region });
  }, [provider, kind, region]);
  return useScopedResource(fetchPricing);
}

export type PricingState = ReturnType<typeof useReleasePricing>;
export const usd = (value: number, digits = 5) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  }).format(value);

const million = 1_000_000;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const compactCount = (value: number) => compact.format(value).toLowerCase();

// Widen the increments as volume grows so smaller projects get useful travel on the track.
function volumeSteps(firstStep: number, max: number) {
  const steps: number[] = [];
  let step = firstStep;
  for (let count = 0; count <= max; count += step) {
    steps.push(count);
    if (count === step * 100) step *= 10;
  }
  return steps;
}

const requestVolumes = volumeSteps(1000, 10 * million);
const buildVolumes = volumeSteps(1, million);
const buildDurations = [
  [1, 2],
  [2, 5],
  [5, 10],
  [10, 20],
  [20, 40],
  [40, 60],
  [60, 120],
  [120, 240],
  [240, 480],
] as const;
type Duration = (typeof buildDurations)[number];
const durationLabel = ([min, max]: Duration) => `${min}–${max} min`;

function extendedCost(quantity: number | null, rate: number | null | undefined) {
  if (quantity === 0) return 0;
  return quantity != null && rate != null ? quantity * rate : null;
}

function costLabel(value: number | null) {
  if (value == null) return "—";
  return value > 0 && value < 0.01 ? "<$0.01" : usd(value, 2);
}

type Bounds = { min: number | null; max: number | null };

function formatRange({ min, max }: Bounds, format: (value: number) => string) {
  if (min == null || max == null) return "—";
  const low = format(min);
  const high = format(max);
  return low === high ? low : `${low}–${high}`;
}

function addCost(a: number | null, b: number | null) {
  return a == null || b == null ? null : a + b;
}

function EstimateSlider<T>({
  label,
  values,
  selected,
  onChange,
  format,
  accessibleValue,
}: {
  label: string;
  values: readonly T[];
  selected: T;
  onChange: (value: T) => void;
  format: (value: T) => string;
  accessibleValue?: string;
}) {
  const id = useId();
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-sm font-medium">
        <label htmlFor={id}>{label}</label>
        <output htmlFor={id} aria-live="off" className="tabular-nums">
          {format(selected)}
        </output>
      </div>
      <div className="flex h-8 items-center">
        <RangeInput
          id={id}
          min={0}
          max={values.length - 1}
          step={1}
          value={values.indexOf(selected)}
          aria-valuetext={accessibleValue ?? format(selected)}
          onChange={(event) => onChange(values[event.currentTarget.valueAsNumber])}
        />
      </div>
      <div
        aria-hidden="true"
        className="flex justify-between text-xs tabular-nums text-muted-foreground"
      >
        <span>{format(values[0])}</span>
        <span>{format(values[values.length - 1])}</span>
      </div>
    </div>
  );
}

export function ReleaseEstimate({
  pricing,
  machine,
  pageCache = false,
  region,
}: {
  pricing: PricingState;
  machine: string;
  pageCache?: boolean;
  region: string;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const breakdownId = useId();
  const [duration, setDuration] = useState<Duration>(buildDurations[0]);
  const [builds, setBuilds] = useState(30);
  const [requests, setRequests] = useState(100_000);
  const quote = pricing.data;
  const buildRate = quote?.machines.find((item) => item.id === machine)?.perMinute;
  const perBuild = {
    min: extendedCost(duration[0], buildRate),
    max: extendedCost(duration[1], buildRate),
  };
  const buildMinutes = { min: builds * duration[0], max: builds * duration[1] };
  const monthlyBuilds = {
    min: extendedCost(buildMinutes.min, buildRate),
    max: extendedCost(buildMinutes.max, buildRate),
  };
  const millionsOfRequests = requests / million;
  const lines = (quote?.monthly ?? []).filter(meter => !meter.requiresPageCache || pageCache).map((meter) => {
    const scale = meter.perMillionRequests ? millionsOfRequests : 1;
    const quantity = {
      min: extendedCost(scale, meter.quantityRange?.min ?? meter.quantity),
      max: extendedCost(scale, meter.quantityRange?.max ?? meter.quantity),
    };
    const cost = {
      min: extendedCost(quantity.min, meter.rate),
      max: extendedCost(quantity.max, meter.rate),
    };
    return { ...meter, quantity, cost };
  });
  const hosting = lines.reduce<Bounds>(
    (sum, { cost }) => ({
      min: addCost(sum.min, cost.min),
      max: addCost(sum.max, cost.max),
    }),
    { min: 0, max: 0 },
  );
  const total = {
    min: addCost(hosting.min, monthlyBuilds.min),
    max: addCost(hosting.max, monthlyBuilds.max),
  };
  const hasTrafficPricing = lines.some((line) => line.perMillionRequests);
  const partial = buildRate == null || lines.some((line) => line.rate == null);
  return (
    <section className="@container rounded-2xl bg-card">
      <header className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-b border-border px-5 py-4">
        <div>
          <h2 className="text-base font-semibold">Estimated monthly cost</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">USD · {region}</p>
        </div>
        {pricing.loading ? (
          <SkeletonBlock className="h-7 w-20" />
        ) : (
          quote && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <output
                aria-label="Estimated monthly cost"
                className="text-xl font-semibold tabular-nums"
              >
                {formatRange(total, costLabel)}
              </output>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                aria-expanded={detailsOpen}
                aria-controls={breakdownId}
                onClick={() => setDetailsOpen((open) => !open)}
              >
                {detailsOpen ? "Hide price breakdown" : "Show price breakdown"}
                <Icon
                  name="chevron-down"
                  className={`size-3.5 motion-safe:transition-transform ${detailsOpen ? "rotate-180" : ""}`}
                />
              </Button>
            </div>
          )
        )}
      </header>
      {pricing.loading ? (
        <div aria-busy="true" className="grid gap-5 p-5 @min-[34rem]:grid-cols-2">
          <SkeletonBlock className="h-24 w-full" />
          <SkeletonBlock className="h-24 w-full" />
        </div>
      ) : (
        quote && (
          <>
            <div className="grid @min-[34rem]:grid-cols-2">
              <div className="flex min-w-0 flex-col justify-between gap-3 px-5 py-4">
                {hasTrafficPricing && (
                  <EstimateSlider
                    label="Monthly requests"
                    values={requestVolumes}
                    selected={requests}
                    onChange={setRequests}
                    format={compactCount}
                    accessibleValue={number.format(requests)}
                  />
                )}
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
                  <span className="text-muted-foreground">Hosting cost</span>
                  <output aria-label="Monthly hosting cost" className="font-medium tabular-nums">
                    {formatRange(hosting, costLabel)}
                  </output>
                </div>
              </div>
              <div className="min-w-0 space-y-3 border-t border-border px-5 py-4 @min-[34rem]:border-s @min-[34rem]:border-t-0">
                <EstimateSlider
                  label="Monthly builds"
                  values={buildVolumes}
                  selected={builds}
                  onChange={setBuilds}
                  format={compactCount}
                  accessibleValue={number.format(builds)}
                />
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
                  <span className="text-muted-foreground">
                    Build cost <span className="text-xs">· {durationLabel(duration)} each</span>
                  </span>
                  <output aria-label="Monthly build cost" className="font-medium tabular-nums">
                    {formatRange(monthlyBuilds, costLabel)}
                  </output>
                </div>
              </div>
            </div>
            <div
              id={breakdownId}
              hidden={!detailsOpen}
              className="space-y-4 border-t border-border px-5 py-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <h3 className="text-sm font-semibold">Price breakdown</h3>
                <span className="text-xs text-muted-foreground">
                  {formatRange(perBuild, usd)} per build
                </span>
              </div>
              <EstimateSlider
                label="Billable minutes per build"
                values={buildDurations}
                selected={duration}
                onChange={setDuration}
                format={durationLabel}
              />
              <table className="w-full text-start text-xs tabular-nums">
                <thead className="text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-2 pe-2 text-start font-normal">
                      Usage
                    </th>
                    <th scope="col" className="py-2 pe-2 text-start font-normal">
                      Unit price
                    </th>
                    <th scope="col" className="py-2 text-end font-normal">
                      Cost
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border border-t border-border">
                  <tr>
                    <th scope="row" className="py-2 pe-2 text-start font-medium">
                      Build machine · {machine}
                      <span className="block font-normal text-muted-foreground">
                        {formatRange(buildMinutes, number.format)} min
                      </span>
                    </th>
                    <td className="py-2 pe-2 text-muted-foreground">
                      {buildRate == null ? "Unavailable" : `${usd(buildRate)} / min`}
                    </td>
                    <td className="py-2 text-end">{formatRange(monthlyBuilds, costLabel)}</td>
                  </tr>
                  {lines.map((line) => (
                    <tr key={line.label}>
                      <th scope="row" className="py-2 pe-2 text-start font-medium">
                        {line.label}
                        <span className="block font-normal text-muted-foreground">
                          {formatRange(line.quantity, number.format)} {line.unit}
                        </span>
                      </th>
                      <td className="py-2 pe-2 text-muted-foreground">
                        {line.rate == null ? "Unavailable" : `${usd(line.rate, 8)} / ${line.unit}`}
                      </td>
                      <td className="py-2 text-end">{formatRange(line.cost, costLabel)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="grid gap-4 border-t border-border pt-4 text-xs leading-relaxed text-muted-foreground @min-[34rem]:grid-cols-2 @min-[34rem]:gap-6">
                <div className="space-y-1.5">
                  <h4 className="text-sm font-medium text-foreground">Usage assumptions</h4>
                  {quote.rangeExplanation && <p>{quote.rangeExplanation}</p>}
                  <p>{quote.assumptions}</p>
                </div>
                <div className="space-y-1.5">
                  <h4 className="text-sm font-medium text-foreground">Billing details</h4>
                  <p>{quote.billingNotes}</p>
                </div>
              </div>
              {quote.sources.length > 0 && (
                <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-border pt-3 text-xs">
                  <h4 className="font-medium">Pricing sources</h4>
                  {quote.sources.map((source) => (
                    <a
                      key={source.url}
                      className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
                      href={source.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {source.name}
                    </a>
                  ))}
                </div>
              )}
            </div>
          </>
        )
      )}
      {!pricing.loading && (!quote || partial) && (
        <p className="px-5 py-3 text-sm text-muted-foreground">
          Some rates are unavailable.{" "}
          <button type="button" className="underline" onClick={pricing.refresh}>
            Retry
          </button>
        </p>
      )}
      {quote && !pricing.loading && (
        <footer className="flex items-start gap-2 rounded-b-2xl border-t border-border/60 bg-primary/[0.03] px-5 py-3 text-xs leading-5 text-muted-foreground">
          <Icon name="info" aria-hidden className="mt-0.5 size-4 shrink-0" />
          <p>
            <span className="font-medium text-foreground">Billed monthly for actual usage.</span>{" "}
            Estimate excludes discounts and free allowances.
          </p>
        </footer>
      )}
    </section>
  );
}

function ComposeResources({ plan, account, region }: {
  plan: AwsComposeOptions;
  account: Credential | null;
  region: string;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<"list" | "topology">("list");
  return (
    <section aria-label="AWS resources" className="rounded-2xl bg-card">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">AWS resources · {region}</h2>
          {account && (
            <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              <bdi>{account.name}</bdi>
              <AccountSummary account={account} />
            </div>
          )}
        </div>
        <Tabs
          ariaLabel="AWS resource view"
          variant="pills"
          size="sm"
          className="max-w-full rounded-2xl bg-background/60 p-1"
          tabs={[
            { key: "list", label: t.dashboard.pages.projects.view.list, icon: "list" },
            { key: "topology", label: t.projects.sidebar.tabs.topology, icon: "network" },
          ]}
          value={view}
          onChange={setView}
        />
      </header>
      {view === "list" ? (
        <div className="px-5 py-1"><AwsComposeSummary plan={plan} /></div>
      ) : (
        <AwsComposeTopology plan={plan} />
      )}
    </section>
  );
}

function ServerComparison({ destination, onChooseServer }: {
  destination: AwsReleaseDestination;
  onChooseServer?: () => void;
}) {
  const { credentialId, region } = destination;
  const size = COMPUTE_PROVIDERS.aws.size;
  const estimate = useScopedResource(useCallback(() =>
    estimateComputeDestination({ provider: "aws", credentialId, region, size, diskGiB: DEFAULT_VM_DISK_GIB }),
    [credentialId, region, size],
  ));
  return (
    <div className="space-y-3">
      <ComputePriceReview estimate={estimate.data} pending={estimate.loading || estimate.refreshing} retry={estimate.refresh} />
      <p className="text-sm leading-5">
        Choose one server for a small stack that can share resources and downtime. You manage updates, storage and recovery.
      </p>
      <p className="text-xs leading-5 text-muted-foreground">
        Docker Compose on EC2 · {region} · {size} · {DEFAULT_VM_DISK_GIB} GiB disk.
        The 30-day estimate covers the instance, disk and IPv4 address. Check that the stack fits.
        Transfer, backups and managed services cost extra.
      </p>
      {onChooseServer && <Button type="button" variant="secondary" size="sm" onClick={onChooseServer}>
        Choose a server <Icon name="arrow-right" className="rtl:rotate-180" />
      </Button>}
    </div>
  );
}

function ComposeComparison({ destination, monthly, onChooseServer }: {
  destination: AwsReleaseDestination;
  monthly: string;
  onChooseServer?: () => void;
}) {
  const [compare, setCompare] = useState(false);
  const comparisonId = useId();
  return (
    <div className="px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3 basis-64">
          <AppLogo src="/provider-logos/aws-ec2-instance.svg" className="size-8 shrink-0 rounded-lg" />
          <div>
            <h3 className="text-sm font-semibold">Managed containers or one server?</h3>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              Managed containers let you size each service separately. Small stacks may cost less on one server.
            </p>
          </div>
        </div>
        <Button type="button" variant="secondary" size="sm" aria-expanded={compare} aria-controls={comparisonId}
          onClick={() => setCompare((open) => !open)}>
          Compare server costs
          <Icon name="chevron-down" className={`motion-safe:transition-transform ${compare ? "rotate-180" : ""}`} />
        </Button>
      </div>
      <div id={comparisonId} hidden={!compare}>
        {compare && (
          <div className="mt-4 grid gap-3 @min-[37rem]:grid-cols-2">
            <div className="min-w-0 space-y-3 rounded-xl bg-muted/40 p-4">
              <h4 className="flex items-center gap-2 text-sm font-semibold">
                <AppLogo src="/provider-logos/aws-ecs.svg" className="size-6 shrink-0 rounded-md" />
                Managed containers
                <span className="ms-auto text-xs font-medium text-muted-foreground">Selected</span>
              </h4>
              <div className="rounded-xl bg-background p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-sm font-medium">Planned stack per month</span>
                  <strong className="text-xl font-semibold tabular-nums">{monthly}</strong>
                </div>
                <p className="mt-3 border-t border-border/50 pt-3 text-xs leading-relaxed text-muted-foreground">
                  Includes the resources below at your selected usage. Running containers are billed even when traffic is low.
                </p>
              </div>
              <p className="text-sm leading-5">
                Choose managed containers when services need different sizes or you want AWS to manage the servers.
              </p>
              <p className="text-xs leading-5 text-muted-foreground">
                Amazon ECS on Fargate runs your containers. Managed databases and storage are billed separately.
              </p>
            </div>
            <div className="min-w-0 space-y-3 rounded-xl bg-muted/40 p-4">
              <h4 className="flex items-center gap-2 text-sm font-semibold">
                <AppLogo src="/provider-logos/aws-ec2-instance.svg" className="size-6 shrink-0 rounded-md" />
                One virtual server
              </h4>
              <ServerComparison destination={destination} onChooseServer={onChooseServer} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const transferVolumes = volumeSteps(1, 100_000);
const minutesPerBuild = [1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 480];
const rangeLabel = ({ low, high }: { low: number; high: number }) =>
  formatRange({ min: low, max: high }, costLabel);

export function useAwsComposeAccount(credentialId?: string) {
  return useScopedResource(useCallback(async () => {
    if (!credentialId) return null;
    const { data } = await credentialsApi.list();
    return data.find(item => item.provider === CLOUD_ACCOUNTS.aws.credential &&
      item.id === credentialId && item.status === "active" &&
      item.publicFields?.administratorAccess === "on") ?? null;
  }, [credentialId]));
}

export function AwsComposeApproval({ account, intent, confirmed, onConfirm }: {
  account: ReturnType<typeof useAwsComposeAccount>;
  intent: "update" | "save" | "create";
  confirmed: boolean;
  onConfirm: (confirmed: boolean) => void;
}) {
  const confirmId = useId();
  if (account.loading || account.refreshing) return <SkeletonBlock className="h-16 w-full rounded-2xl" />;
  if (!account.data) {
    return (
      <p role="alert" className="rounded-2xl bg-card px-4 py-3 text-sm text-danger">
        Check administrator access for this account in Destination.{" "}
        <button type="button" className="underline" onClick={account.refresh}>Check access again</button>
      </p>
    );
  }
  return (
    <div className="flex items-start gap-3 rounded-2xl bg-card px-4 py-3">
      <Checkbox id={confirmId} className="mt-0.5 aria-[checked=false]:border-muted-foreground/60" checked={confirmed} onCheckedChange={onConfirm} />
      <label htmlFor={confirmId} className="min-w-0 cursor-pointer text-sm leading-5 [overflow-wrap:anywhere]">
        {intent === "save" ? "I reviewed the estimate for" : intent === "update" ? "I approve updates in" : "I approve resource creation in"}{" "}
        <bdi className="font-medium">{account.data.name}</bdi>.
        <span className="mt-1 block text-xs leading-4 text-muted-foreground">
          {intent === "save" ? "Saving keeps this project in draft. No resources are created." : "Uses admin access. AWS bills actual usage."}
        </span>
      </label>
    </div>
  );
}

export function AwsComposeEstimate({ destination, account, plan, buildsImages, buildMinuteUsd, locked, onResetApproval, onChooseServer }: {
  destination: AwsReleaseDestination;
  account: Credential | null;
  plan: AwsComposeOptions;
  buildsImages: boolean;
  buildMinuteUsd?: number;
  locked: boolean;
  onResetApproval: () => void;
  onChooseServer?: () => void;
}) {
  const [usage, setUsage] = useState({ requests: 100_000, transferGB: 10, builds: 30, minutes: 2 });
  const publicRoute = awsComposePublic(plan);
  const jobs = Object.values(plan.services).some(item => item.target === "job");
  const quote = estimateAwsCompose(plan, {
    ...usage,
    minutes: buildsImages ? usage.minutes : 0,
    region: destination.region,
    buildSize: destination.buildSize,
    buildMinuteUsd,
  });
  function adjust(key: keyof typeof usage) {
    return (value: number) => {
      setUsage(previous => ({ ...previous, [key]: value }));
      if (plan.confirmed && !locked) onResetApproval();
    };
  }
  const monthly = rangeLabel(quote);
  return (
    <div className="space-y-5">
      <ComposeResources plan={plan} account={account} region={destination.region} />
      <section aria-label="Monthly cost estimate" className="@container divide-y divide-border/60 rounded-2xl bg-card">
        <header className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
          <h2 className="text-base font-semibold">Estimated monthly cost</h2>
          <output aria-label="Estimated monthly cost" className="text-xl font-semibold tabular-nums">{monthly}</output>
        </header>
        {!locked && (
          <ComposeComparison destination={destination} monthly={monthly} onChooseServer={onChooseServer} />
        )}
        <div className="space-y-3 px-5 py-4">
          <dl className="space-y-2 text-sm">
            {quote.items.map(item => (
              <div key={item.name} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2">
                <dt className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{item.name}</dt>
                <dd className="tabular-nums">{rangeLabel(item)}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs leading-5 text-muted-foreground">{quote.note}</p>
          {(publicRoute || buildsImages || jobs) && (
            <details>
              <DisclosureSummary className="text-sm">Usage assumptions</DisclosureSummary>
              <div className="grid gap-4 pt-3 @min-[32rem]:grid-cols-2">
                {publicRoute && <>
                  <EstimateSlider label="Monthly requests" values={requestVolumes} selected={usage.requests} format={compactCount}
                    accessibleValue={number.format(usage.requests)} onChange={adjust("requests")} />
                  <EstimateSlider label="Monthly transfer" values={transferVolumes} selected={usage.transferGB}
                    format={value => compactCount(value) + " GB"} onChange={adjust("transferGB")} />
                </>}
                {(buildsImages || jobs) && <EstimateSlider label="Monthly deployments" values={buildVolumes}
                  selected={usage.builds} format={compactCount} onChange={adjust("builds")} />}
                {buildsImages && <EstimateSlider label="Minutes per build" values={minutesPerBuild}
                  selected={usage.minutes} format={value => value + " min"} onChange={adjust("minutes")} />}
              </div>
            </details>
          )}
        </div>
      </section>
    </div>
  );
}
