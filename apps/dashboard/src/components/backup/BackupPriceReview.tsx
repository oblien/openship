"use client";

import { useId, useState } from "react";
import { DEFAULT_RETAIN_COUNT, type CloudBackupProvider } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { Toggle } from "@/components/project-settings/ServerSideSwitch";
import { computePriceFormats } from "@/components/servers/compute-pricing";
import { DisclosureSummary } from "@/components/ui/DisclosureSummary";
import { RangeInput } from "@/components/ui/RangeInput";
import { backupPriceSources, estimateBackupPrice, type BackupUsage } from "./backup-pricing";

interface Props {
  provider: CloudBackupProvider;
  region?: string;
  disabled: boolean;
}

// Even at maximum usage these scenarios fit the first S3 storage and transfer tiers.
const sizes = [0.1, 0.25, 0.5, ...Array.from({ length: 100 }, (_, i) => i + 1)];
const runs = [...Array.from({ length: 61 }, (_, i) => i), 90, 120, 180, 240, 360, 480, 720];

export function BackupPriceReview({ provider, region, disabled }: Props) {
  const { t, locale } = useI18n();
  const id = useId();
  const m = t.misc.backups;
  const pricing = t.servers.compute.pricing;
  const [usage, setUsage] = useState<BackupUsage>({
    sizeGb: 5, retained: DEFAULT_RETAIN_COUNT, backups: 30, restores: 0, freeTier: true,
  });
  const quote = estimateBackupPrice(provider, region, usage);
  const r2 = provider === "cloudflare";
  const product = r2 ? m.providerR2 : m.providerAws;
  const source = (
    <a href={backupPriceSources[provider]} target="_blank" rel="noopener noreferrer"
      className="underline underline-offset-2 hover:text-foreground">{product} ↗</a>
  );
  if (!quote) return (
    <p className="rounded-xl bg-background p-4 text-sm text-muted-foreground">
      {pricing.unavailable} {source}
    </p>
  );

  const { hourly: rate, monthly } = computePriceFormats(locale);
  const cost = (value: number) => value > 0 && value < 0.01
    ? `<${monthly.format(0.01)}` : monthly.format(value);
  const low = cost(quote.legacyTotal ?? quote.total);
  const high = cost(quote.total);
  const count = new Intl.NumberFormat(locale);
  const gb = (value: number) => `${count.format(value)} GB`;
  const controls = [
    { key: "sizeGb", label: m.estimateSize, values: sizes, min: 0, max: sizes.length - 1 },
    { key: "retained", label: m.estimateRetained, min: 1, max: 365 },
    { key: "backups", label: m.estimateRuns, values: runs, min: 0, max: runs.length - 1 },
    { key: "restores", label: m.estimateRestores, min: 0, max: 100 },
  ] as const;
  const rows = [
    { key: "storage", label: m.summaryTitle, unit: "GB" },
    { key: "writes", label: r2 ? "PUT · A" : "PUT", unit: "1M" },
    { key: "reads", label: r2 ? "GET · B" : "GET", unit: "1M" },
    { key: "transfer", label: m.estimateTransfer, unit: "GB" },
  ] as const;
  const allowance = r2 ? m.estimateR2Free : m.estimateAwsFree;

  return (
    <details className="@container rounded-xl bg-background px-4 py-2">
      <DisclosureSummary valueLabel={
        <output aria-label={pricing.title} className="text-lg font-semibold tabular-nums text-foreground">
          <bdi>{low === high ? high : `${low}–${high}`}</bdi>
        </output>
      }>
        <span className="block text-sm font-medium">{pricing.title}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">
          <bdi>{r2 ? "R2 Standard" : `S3 Standard · ${region}`}</bdi> · <bdi>{gb(quote.lines.storage.quantity)}</bdi>
          {usage.freeTier && (r2 || usage.restores > 0) && <> · {m.estimateFree}</>}
        </span>
      </DisclosureSummary>

      <div className="mt-2 space-y-3 border-t border-border/60 py-3">
        <p className="text-xs leading-relaxed text-muted-foreground">{m.estimateHint}</p>
        <div className="grid gap-x-6 gap-y-2 @min-[28rem]:grid-cols-2">
          {controls.map((control) => {
            const { key, label, min, max } = control;
            const values = "values" in control ? control.values : undefined;
            const selected = usage[key];
            const text = key === "sizeGb" ? gb(selected) : count.format(selected);
            const inputId = `${id}-${key}`;
            return (
              <div key={key} className="min-w-0">
                <div className="flex items-baseline justify-between gap-2 text-sm font-medium">
                  <label htmlFor={inputId}>{label}</label>
                  <output htmlFor={inputId} aria-live="off" className="whitespace-nowrap tabular-nums">{text}</output>
                </div>
                <div className="flex h-8 items-center">
                  <RangeInput id={inputId} min={min} max={max} step={1} disabled={disabled}
                    value={values ? values.indexOf(selected) : selected} aria-valuetext={text}
                    onChange={(event) => {
                      const index = event.currentTarget.valueAsNumber;
                      setUsage({ ...usage, [key]: values ? values[index] : index });
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-between gap-3 text-xs">
          <span>{allowance}</span>
          <Toggle checked={usage.freeTier} disabled={disabled} aria-label={allowance}
            onChange={(freeTier) => setUsage({ ...usage, freeTier })} />
        </div>
        <dl className="divide-y divide-border/50 border-y border-border/60 text-sm tabular-nums">
          {rows.map(({ key, label, unit }) => {
            const line = quote.lines[key];
            return (
              <div key={key} className="flex items-baseline justify-between gap-3 py-2">
                <dt className="flex flex-wrap items-baseline gap-x-2">
                  <span>{label}</span>
                  <bdi className="text-xs text-muted-foreground">
                    {unit === "GB" ? gb(line.quantity) : count.format(line.quantity)} · {rate.format(line.rate)} / {unit}
                  </bdi>
                </dt>
                <dd><bdi>{cost(line.cost)}</bdi></dd>
              </div>
            );
          })}
        </dl>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {r2 && <>{m.estimateRounding} </>}
          {quote.legacyTotal != null && <>{m.estimateTransition} </>}
          {m.estimateBilling} {source}
          {!r2 && <> · <time dateTime="2026-12-12">{new Date(2026, 11, 12).toLocaleDateString(locale)}</time></>}
        </p>
      </div>
    </details>
  );
}
