"use client";

import type { ReactNode } from "react";
import { ComputeSizePicker } from "@/components/servers/ComputeSizePicker";
import type { PricingState } from "./ReleaseEstimate";
import {
  availableAwsBuildMachines,
  awsReleaseRegions,
  awsPageCacheEnabled,
  isAwsBuildSize,
  type AwsReleaseDestination,
} from "@repo/core";
import { RegionSelect } from "@/components/ui/RegionSelect";
import { useI18n } from "@/components/i18n-provider";
import { Switch } from "@/components/ui/Switch";
import { SkeletonBlock } from "@/components/ui/Skeleton";

export function AwsReleaseFields({
  pricing,
  account,
  value,
  locked,
  buildsImages,
  onChange,
}: {
  pricing?: PricingState;
  account: ReactNode;
  value: AwsReleaseDestination;
  locked: boolean;
  buildsImages?: boolean;
  onChange(value: AwsReleaseDestination): void;
}) {
  const { t } = useI18n();
  const copy = t.deploy.targetStep.options;
  const machines = availableAwsBuildMachines(value.kind, value.region).map((machine) => ({
    id: machine.size,
    label: machine.name,
    vcpus: machine.vcpus,
    memoryGiB: machine.memoryGiB,
    diskGB: machine.diskGB,
    perMinuteUsd:
      pricing?.data?.machines.find((item) => item.id === machine.size)?.perMinute ?? undefined,
  }));
  const selectedSize = value.buildSize ?? "small";
  const selected = machines.find((machine) => machine.id === selectedSize);
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {account}
        <RegionSelect
          value={value.region}
          disabled={locked}
          regions={awsReleaseRegions(value.kind)}
          onChange={(region) => {
            const sizes = availableAwsBuildMachines(value.kind, region);
            const keepSize = sizes.some((machine) => machine.size === selectedSize);
            onChange({ ...value, region, ...(keepSize ? {} : { buildSize: undefined }) });
          }}
        />
      </div>
      {value.kind === "compose" && !buildsImages && (
        <p className="text-sm text-muted-foreground">Prebuilt images don’t need a build machine.</p>
      )}
      {(value.kind !== "compose" || buildsImages) && (
        <>
          <ComputeSizePicker
            provider="aws"
            region={value.region}
            build={{
              label: copy.buildMachine,
              hint: value.kind === "compose"
                ? "AWS CodeBuild builds your Dockerfiles on this machine. Amazon ECR stores the images in a private registry."
                : undefined,
              environment:
                value.kind === "node" ? "CodeBuild · Linux ARM64" : "CodeBuild · Linux x86-64",
            }}
            value={selectedSize}
            sizes={machines}
            onSelect={(buildSize) => {
              if (isAwsBuildSize(buildSize)) onChange({ ...value, buildSize });
            }}
          />
          {pricing?.loading && <SkeletonBlock className="h-4 w-32" />}
          {!selected && (
            <p role="status" className="text-xs text-muted-foreground">
              {machines.length
                ? "Choose a build size available in this region."
                : "Choose a region that supports this build environment."}
            </p>
          )}
          {selected && pricing && !pricing.loading && selected.perMinuteUsd == null && (
            <p className="text-xs text-muted-foreground">
              Build rate unavailable.{" "}
              <button type="button" className="underline" onClick={pricing.refresh}>
                Retry
              </button>
            </p>
          )}
        </>
      )}
      {value.kind !== "compose" && (
        <div className="divide-y divide-border">
          <div className="flex items-center justify-between gap-4 py-3">
            <div>
              <p className="text-sm">{copy.buildCache}</p>
              <p className="text-xs text-muted-foreground">{copy.buildCacheHelp}</p>
            </div>
            <Switch
              checked={value.buildCache !== false}
              ariaLabel={copy.buildCache}
              onChange={(buildCache) => onChange({ ...value, buildCache })}
            />
          </div>
          {value.kind === "node" && (
            <div className="flex items-center justify-between gap-4 py-3">
              <div>
                <p className="text-sm">{copy.pageCache}</p>
                <p className="text-xs text-muted-foreground">{copy.pageCacheHelp}</p>
              </div>
              <Switch
                checked={awsPageCacheEnabled(value)}
                ariaLabel={copy.pageCache}
                onChange={(pageCache) => onChange({ ...value, pageCache })}
              />
            </div>
          )}
        </div>
      )}
      {value.kind === "static" && (
        <p className="text-sm text-muted-foreground">
          CodeBuild builds your site. CloudFront serves the output from a private S3 bucket over
          HTTPS.
        </p>
      )}
    </div>
  );
}
