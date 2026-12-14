import { Icon as UiIcon, type IconName } from "@repo/ui/icons";

export function WizardSteps({
  label,
  steps,
  current,
  disabled,
  onBackTo,
  summaries,
  reserveSummarySpace = false,
}: {
  label: string;
  steps: readonly (string | { label: string; icon: IconName })[];
  current: number;
  disabled: boolean;
  onBackTo: (step: number) => void;
  summaries?: readonly (string | null)[];
  /** Keep a two-line row height as completed steps gain a summary. */
  reserveSummarySpace?: boolean;
}) {
  return (
    <ol className="space-y-1 p-3" aria-label={label}>
      {steps.map((step, index) => {
        const title = typeof step === "string" ? step : step.label;
        const stepIcon = typeof step === "string" ? undefined : step.icon;
        const marker = index < current ? "check" : stepIcon;
        return (
          <li key={title} aria-current={index === current ? "step" : undefined} className="group/step relative">
            <div aria-hidden="true" className="pointer-events-none absolute -inset-y-0.5 start-3 z-10 flex w-7 flex-col items-center gap-9">
              <span className={`w-px flex-1 group-first/step:invisible ${index <= current ? "bg-primary/40" : "bg-muted-foreground/30"}`} />
              <span className={`w-px flex-1 group-last/step:invisible ${index < current ? "bg-primary/40" : "bg-muted-foreground/30"}`} />
            </div>
            <button
              type="button"
              disabled={index >= current || disabled}
              onClick={() => onBackTo(index)}
              className={`flex w-full items-center gap-3 rounded-xl px-3 text-start text-sm transition-colors enabled:hover:bg-muted/60 ${reserveSummarySpace ? "min-h-15 py-2" : "py-3"} ${index === current ? "bg-primary/5 font-medium text-foreground" : "text-muted-foreground"}`}
            >
              <span
                className={`grid size-7 shrink-0 place-items-center rounded-full text-xs font-medium ${index === current ? "bg-primary text-primary-foreground" : index < current ? "bg-primary/10 text-primary" : "bg-muted"}`}
              >
                {marker ? <UiIcon name={marker} className="size-4" /> : index + 1}
              </span>
              <span className={reserveSummarySpace ? "min-w-0 truncate" : "min-w-0 break-words"}>
                {title}
                {summaries?.[index] && (
                  <span className={`mt-1 block text-xs font-normal text-muted-foreground ${reserveSummarySpace ? "truncate" : "break-words"}`}
                    title={reserveSummarySpace ? summaries[index] : undefined}>
                    <bdi>{summaries[index]}</bdi>
                  </span>
                )}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
