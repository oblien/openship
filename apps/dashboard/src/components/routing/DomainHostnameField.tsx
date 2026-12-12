import { useId } from "react";
import { useI18n } from "@/components/i18n-provider";

export function DomainHostnameField({ hostname, onHostnameChange, free, label, fieldError, required = true }: {
  hostname: string;
  onHostnameChange: (hostname: string) => void;
  free?: { suffix: string; placeholder?: string };
  label?: string;
  fieldError?: string;
  required?: boolean;
}) {
  const inputId = useId();
  const { t } = useI18n();
  const d = t.projectSettings.domains.add;
  return (
    <div className="space-y-2">
      <label htmlFor={inputId} className="text-[13px] font-medium text-foreground">
        {label ?? (free ? d.subdomain : d.domainName)}
      </label>
      <div className="flex items-center overflow-hidden rounded-xl border border-border bg-background transition-colors focus-within:border-primary/40">
        <input
          id={inputId}
          aria-invalid={fieldError ? true : undefined}
          aria-describedby={fieldError ? inputId + "-error" : undefined}
          maxLength={253}
          required={required}
          placeholder={free ? free.placeholder || d.defaultAppName : d.customPlaceholder}
          value={hostname}
          onChange={(event) => onHostnameChange(event.target.value)}
          className="min-w-0 flex-1 bg-transparent px-4 py-3 text-sm text-foreground outline-none placeholder:text-muted-foreground/60"
        />
        {free && (
          <span className="shrink-0 pe-4 text-sm text-muted-foreground">.{free.suffix}</span>
        )}
      </div>
      {fieldError && <p id={inputId + "-error"} className="text-xs text-danger">{fieldError}</p>}
    </div>
  );
}
