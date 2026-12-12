import type { ReactNode } from "react";
import type { SetupStepProgress } from "@repo/core";
import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";

export function ServerProgressSteps({
  id,
  steps,
  labels,
  running,
  renderMessage,
}: {
  id?: string;
  steps: Pick<SetupStepProgress, "id" | "status" | "message">[];
  labels: Record<string, string>;
  running: boolean;
  renderMessage?: (message: string) => ReactNode;
}) {
  const stepStatus = useI18n().t.servers.networks.managed.stepStatus;
  return (
    <ol id={id} className="mt-5 space-y-1">
      {steps.map((step) => {
        const effective = step.status === "running" && !running ? "interrupted" : step.status;
        const StepIcon =
          effective === "completed"
            ? "check-circle"
            : effective === "failed"
              ? "alert-circle"
              : effective === "running"
                ? "spinner"
                : effective === "interrupted"
                  ? "pause-circle"
                  : effective === "skipped"
                    ? "minus"
                    : "circle";
        return (
          <li
            key={step.id}
            className={`rounded-xl px-3 py-2.5 ${effective === "running" ? "bg-primary/5" : effective === "failed" ? "bg-danger/5" : ""}`}
            aria-current={effective === "running" ? "step" : undefined}
          >
            <div className="flex items-center gap-2.5">
              <UiIcon
                name={StepIcon}
                aria-hidden="true"
                className={`size-4 shrink-0 ${effective === "completed" ? "text-success" : effective === "failed" ? "text-danger" : effective === "running" ? "motion-safe:animate-spin text-primary" : "text-muted-foreground/45"}`}
              />
              <span
                className={`min-w-0 flex-1 text-sm ${effective === "pending" || effective === "skipped" ? "text-muted-foreground" : "text-foreground"}`}
              >
                {labels[step.id] ?? step.id}
              </span>
              <span className="text-xs text-muted-foreground">{stepStatus[effective]}</span>
            </div>
            {step.message && (
              <p
                className={`mt-1.5 break-words ps-[26px] text-xs leading-relaxed ${effective === "failed" ? "text-danger" : "text-muted-foreground"}`}
              >
                {renderMessage ? renderMessage(step.message) : step.message}
              </p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
