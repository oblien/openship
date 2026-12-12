import type { ReactNode } from "react";
import { DomainHostnameField } from "@/components/routing/DomainHostnameField";
import { Icon as UiIcon, type IconName } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

export function ProjectDomainRoutes({
  children,
  tools,
  title,
  setup,
  toggleSetup,
  setupOpen,
  addDisabled,
}: {
  children: ReactNode;
  tools?: ReactNode;
  title?: string;
  setup?: ReactNode;
  toggleSetup?: () => void;
  setupOpen?: boolean;
  addDisabled?: boolean;
}) {
  const { t } = useI18n();
  const actions = t.projectSettings.domains.actions;
  return (
    <div className="space-y-3">
      {(tools || toggleSetup) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {title && <h2 className="me-auto text-sm font-semibold">{title}</h2>}
          {tools}
          {toggleSetup && (
            <ActionButton
              label={setupOpen ? actions.hideSetup : actions.addDomain}
              icon={setupOpen ? "close" : "plus"}
              onClick={toggleSetup}
              disabled={addDisabled}
            />
          )}
        </div>
      )}
      {setupOpen && setup}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 [&>*:only-child]:col-span-full">{children}</div>
    </div>
  );
}

export function AddDomainCard({
  hostname,
  onHostnameChange,
  onSubmit,
  disabled,
  busy,
  free,
  typePicker,
  hostnamePicker,
  description,
  fieldError,
  children,
}: {
  hostname: string;
  onHostnameChange: (value: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  busy: boolean;
  free?: { suffix: string; placeholder?: string };
  typePicker?: ReactNode;
  hostnamePicker?: ReactNode;
  description?: string;
  fieldError?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const d = t.projectSettings.domains.add;
  const canSubmit = !!hostname.trim() && !disabled && !busy;
  return (
    <SectionCard title={d.title} description={description} icon="plus" iconTone="blue">
      {typePicker}
      {/* Providers can open their own connection form. Keep it outside the submit form. */}
      {hostnamePicker}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) onSubmit();
        }}
      >
        {!hostnamePicker && <DomainHostnameField hostname={hostname} onHostnameChange={onHostnameChange} free={free} fieldError={fieldError} />}
        {children}
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={!canSubmit}
            aria-busy={busy}
            className="inline-flex items-center gap-2 rounded-xl bg-foreground px-4 py-2.5 text-[13px] font-medium text-background transition-colors hover:bg-foreground/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <UiIcon
              name={busy ? "spinner" : "plus"}
              className={busy ? "size-4 animate-spin" : "size-4"}
            />
            {d.submit}
          </button>
        </div>
      </form>
    </SectionCard>
  );
}

const ICON_TONES = {
  primary: "bg-primary/10 text-primary",
  emerald: "bg-success-bg text-success",
  blue: "bg-blue-500/10 text-blue-500",
  orange: "bg-orange-500/10 text-orange-500",
} as const;

export function SectionCard({
  title,
  description,
  icon: Icon,
  iconTone = "primary",
  headerBadge,
  actions,
  children,
}: {
  title: string;
  description?: string;
  icon: IconName;
  iconTone?: keyof typeof ICON_TONES;
  headerBadge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-border/50 bg-card">
      <div className="border-b border-border/40 px-5 py-4">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${ICON_TONES[iconTone]}`}
          >
            <UiIcon name={Icon} className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-[14px] font-semibold text-foreground">{title}</h3>
            {description && (
              <p className="mt-0.5 text-[12px] text-muted-foreground">{description}</p>
            )}
          </div>
          {headerBadge ? <div className="shrink-0 self-start">{headerBadge}</div> : null}
        </div>
        {actions ? <div className="mt-4">{actions}</div> : null}
      </div>
      <div className="space-y-4 px-5 py-4">{children}</div>
    </div>
  );
}

export function ActionButton({
  label,
  icon: Icon,
  href,
  onClick,
  disabled,
  spinning,
}: {
  label: string;
  icon: IconName;
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Animate the icon (use with a Loader2 icon for in-flight actions). */
  spinning?: boolean;
}) {
  const className =
    "inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-foreground/[0.06] px-3 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-foreground/[0.1] disabled:cursor-not-allowed disabled:opacity-50";
  const iconClassName = spinning ? "size-3.5 animate-spin" : "size-3.5";

  if (href) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
        <UiIcon name={Icon} className={iconClassName} />
        {label}
      </a>
    );
  }

  return (
    <button onClick={onClick} disabled={disabled} className={className}>
      <UiIcon name={Icon} className={iconClassName} />
      {label}
    </button>
  );
}
