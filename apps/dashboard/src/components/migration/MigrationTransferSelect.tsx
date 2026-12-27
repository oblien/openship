"use client";

import { useId } from "react";
import { useI18n } from "@/components/i18n-provider";
import { CustomSelect } from "@/components/ui/CustomSelect";

export type MigrationTransferChoice = "" | "stream";

export function MigrationTransferSelect({
  value,
  onChange,
  disabled,
}: {
  value: MigrationTransferChoice;
  onChange: (value: MigrationTransferChoice) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const copy = t.migration.wizard.transfer;
  const id = useId();
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="text-sm font-medium">
        {copy.label}
      </label>
      <CustomSelect<MigrationTransferChoice>
        id={id}
        aria-label={copy.label}
        variant="filled"
        triggerClassName="bg-muted/60 hover:bg-muted"
        value={value}
        disabled={disabled}
        onChange={onChange}
        options={[
          { value: "", label: copy.default },
          { value: "stream", label: copy.stream },
        ]}
      />
    </div>
  );
}
