"use client";

import { useId } from "react";
import type { ProviderRegion } from "@repo/core";
import { useI18n } from "@/components/i18n-provider";
import { CustomSelect } from "./CustomSelect";

export function RegionSelect({
  regions,
  value,
  onChange,
  label,
  disabled,
}: {
  regions: readonly ProviderRegion[];
  value: string;
  onChange: (region: string) => void;
  label?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const { t } = useI18n();
  const title = label ?? t.servers.providerPicker.region;
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium">
        {title}
      </label>
      <CustomSelect
        id={id}
        aria-label={title}
        variant="filled"
        searchable
        disabled={disabled}
        value={value}
        placeholder={value || title}
        options={regions.map((region) => ({
          value: region.id,
          label: region.label,
          description: region.id,
        }))}
        onChange={onChange}
      />
    </div>
  );
}
