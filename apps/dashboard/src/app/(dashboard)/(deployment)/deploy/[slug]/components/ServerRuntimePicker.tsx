"use client";

import { Icon as UiIcon } from "@repo/ui/icons";

import React from "react";
import { useI18n } from "@/components/i18n-provider";
import { OptionCard } from "@/components/shared/OptionCard";
import type { RuntimeMode } from "@/context/deployment/types";

interface ServerRuntimePickerProps {
  selected: RuntimeMode;
  onSelect: (runtime: RuntimeMode) => void;
}

const ServerRuntimePicker: React.FC<ServerRuntimePickerProps> = ({ selected, onSelect }) => {
  const { t } = useI18n();
  const runtimeOptions: Array<{
    value: RuntimeMode;
    label: string;
    description: string;
    icon: React.ReactNode;
  }> = [
    {
      value: "docker",
      label: t.deploy.runtime.dockerLabel,
      description: t.deploy.runtime.dockerDesc,
      icon: <UiIcon name="shield-check" className="size-5" />,
    },
    {
      value: "bare",
      label: t.deploy.runtime.bareLabel,
      description: t.deploy.runtime.bareDesc,
      icon: <UiIcon name="terminal" className="size-5" />,
    },
  ];

  return (
    // Runtime and resource controls share the destination page's section rhythm.
    <div className="@container/runtime space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <UiIcon name="server" className="size-4 text-muted-foreground" />
          {t.deploy.runtime.heading}
        </h3>
        <p className="text-sm text-muted-foreground mt-0.5">
          {t.deploy.runtime.subtitle}
        </p>
      </div>

      <div className="grid grid-cols-1 items-stretch gap-3 @min-[24rem]/runtime:grid-cols-2">
        {runtimeOptions.map(option => (
          <OptionCard
            key={option.value}
            value={option.value}
            selected={selected === option.value}
            onSelect={() => onSelect(option.value)}
            icon={option.icon}
            label={option.label}
            description={option.description}
            badge={option.value === "docker" && (
              <span className="inline-flex items-center rounded-md bg-success-bg px-1.5 py-0.5 text-xs font-medium text-success">
                {t.deploy.runtime.recommended}
              </span>
            )}
          />
        ))}
      </div>

      {selected === "bare" && (
        <div className="flex items-start gap-2.5 rounded-xl border border-warning-border bg-warning-bg px-3 py-2.5">
          <UiIcon name="shield-alert" className="size-4 text-warning shrink-0 mt-0.5" />
          <p className="text-xs leading-relaxed text-warning">
            {t.deploy.runtime.caveat}
          </p>
        </div>
      )}
    </div>
  );
};

export default React.memo(ServerRuntimePicker);
