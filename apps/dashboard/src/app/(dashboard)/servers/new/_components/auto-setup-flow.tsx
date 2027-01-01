import { Icon as UiIcon } from "@repo/ui/icons";
import { setupProgress, SetupProgressRows } from "./setup-progress";
import { SetupLogs } from "./setup-logs";
import type { ComponentState, Step } from "./types";
import type { SetupComponentProgress, SetupLogEvent } from "@/lib/api/system";
import { ComponentRow } from "./component-row";
import { useI18n, interpolate } from "@/components/i18n-provider";

const SETUP_STEP_ICONS = ["wifi", "search", "download"] as const;

interface AutoSetupFlowProps {
  step: Step;
  components: ComponentState[];
  overallReady: boolean;
  serverHost: string;
  streamComponents: SetupComponentProgress[];
  streamLogs: SetupLogEvent[];
  streamDone: boolean;
  streamFinalStatus: "completed" | "failed" | null;
  onDone: () => void;
  onRetry: () => void;
}

export function AutoSetupFlow({
  step,
  components,
  overallReady,
  serverHost,
  streamComponents,
  streamLogs,
  streamDone,
  streamFinalStatus,
  onDone,
  onRetry,
}: AutoSetupFlowProps) {
  const { t } = useI18n();
  const SETUP_STEPS = [
    { label: t.servers.setup.stepConnect, Icon: SETUP_STEP_ICONS[0] },
    { label: t.servers.setup.stepCheck, Icon: SETUP_STEP_ICONS[1] },
    { label: t.servers.setup.stepInstall, Icon: SETUP_STEP_ICONS[2] },
  ];

  // ── Map page step to stepper index ────────────────────────────────────
  let stepIndex: number;
  let failed = false;
  let done = false;

  if (step === "checking") {
    stepIndex = 1; // Connect done, Check active
  } else if (step === "results") {
    stepIndex = 3; // All done (no install needed)
    done = true;
  } else if (step === "installing") {
    if (streamDone) {
      if (streamFinalStatus === "completed") {
        stepIndex = 3;
        done = true;
      } else {
        stepIndex = 2;
        failed = true;
      }
    } else {
      stepIndex = 2;
    }
  } else {
    stepIndex = 0;
  }

  const { installed, failedCount, total, percent } = setupProgress(streamComponents);

  return (
    <div className="space-y-4">
      {/* ── Stepper card ───────────────────────────────────────────────── */}
      <div className="bg-card rounded-2xl border border-border/50 p-8 transition-all duration-300">
        <div className="relative">
          {/* Progress line */}
          <div className="absolute top-6 start-[24px] end-[24px] h-[2px] bg-border/50">
            <div
              className="h-full transition-all duration-500 bg-primary"
              style={{
                width: `${Math.min((stepIndex / (SETUP_STEPS.length - 1)) * 100, 100)}%`,
              }}
            />
          </div>

          {/* Step circles */}
          <div className="relative flex justify-between">
            {SETUP_STEPS.map((s, i) => {
              const isCompleted = i < stepIndex || done;
              const isCurrent = i === stepIndex && !done && !failed;
              const isFailed = failed && i === stepIndex;
              const { Icon } = s;

              return (
                <div key={i} className="flex flex-col items-center px-2">
                  <div
                    style={{ boxShadow: "0 0 0 8px var(--card)" }}
                    className={`rounded-full flex items-center justify-center w-12 h-12 transition-all duration-300 ${
                      isFailed
                        ? "bg-destructive"
                        : isCompleted
                          ? "bg-primary"
                          : isCurrent
                            ? "bg-foreground"
                            : "bg-card border-2 border-border"
                    }`}
                  >
                    {isFailed ? (
                      <UiIcon name="x-circle" className="w-6 h-6 text-destructive-foreground" />
                    ) : isCompleted ? (
                      <UiIcon name="check" className="w-6 h-6 text-primary-foreground" />
                    ) : isCurrent ? (
                      <UiIcon name="spinner" className="w-6 h-6 text-background animate-spin" />
                    ) : (
                      <UiIcon name={Icon} className="w-5 h-5 text-muted-foreground" />
                    )}
                  </div>
                  <span
                    className={`text-sm font-normal mt-3 ${
                      isFailed || isCompleted || isCurrent ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {s.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Progress bar (visible during install) */}
        {step === "installing" && !streamDone && (
          <div className="mt-6">
            <div className="flex items-center justify-between text-sm mb-2">
              <span className="text-muted-foreground font-medium">{t.servers.setup.overallProgress}</span>
              <span className="font-bold text-foreground">{percent}%</span>
            </div>
            <div className="h-1.5 rounded-full overflow-hidden bg-border/50">
              <div
                className="h-full transition-all duration-300 bg-primary"
                style={{ width: `${Math.max(percent, 2)}%` }}
              />
            </div>
          </div>
        )}

        {/* Connecting message */}
        {step === "checking" && (
          <p className="mt-6 text-sm text-muted-foreground text-center">
            {interpolate(t.servers.setup.connectingChecking, { host: serverHost })}
          </p>
        )}
      </div>

      {/* ── Component progress (install phase) ─────────────────────────── */}
      {step === "installing" && (
        <div className="bg-card rounded-2xl border border-border/50">
          <div className="flex items-center gap-3 px-5 py-4 border-b border-border/50">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                streamDone
                  ? streamFinalStatus === "completed"
                    ? "bg-success-bg"
                    : "bg-danger-bg"
                  : "bg-primary/10"
              }`}
            >
              {streamDone ? (
                streamFinalStatus === "completed" ? (
                  <UiIcon name="check-circle" className="size-[18px] text-success" />
                ) : (
                  <UiIcon name="x-circle" className="size-[18px] text-danger" />
                )
              ) : (
                <UiIcon name="download" className="size-[18px] text-primary" />
              )}
            </div>
            <div className="flex-1">
              <h2 className="font-semibold text-foreground text-[15px]">
                {streamDone
                  ? streamFinalStatus === "completed"
                    ? t.servers.setup.allComponentsInstalled
                    : t.servers.setup.setupFinishedErrors
                  : t.servers.setup.installingComponents}
              </h2>
              <p className="text-xs text-muted-foreground">
                {streamDone
                  ? interpolate(t.servers.setup.installedOf, {
                      count: String(installed),
                      total: String(total),
                      host: serverHost,
                    })
                  : interpolate(t.servers.setup.settingUp, { host: serverHost })}
              </p>
            </div>
            {!streamDone && (
              <span className="text-xs font-medium text-muted-foreground">
                {installed}/{total}
              </span>
            )}
          </div>

          <SetupProgressRows components={streamComponents} />
        </div>
      )}

      {/* ── All ready (nothing to install) ──────────────────────────────── */}
      {step === "results" && overallReady && (
        <div className="bg-card rounded-2xl border border-border/50">
          <div className="flex items-center gap-3 px-5 py-4 border-b border-border/50">
            <div className="w-9 h-9 bg-success-bg rounded-xl flex items-center justify-center">
              <UiIcon name="check-circle" className="size-[18px] text-success" />
            </div>
            <div>
              <h2 className="font-semibold text-foreground text-[15px]">{t.servers.setup.allRequirementsMetTitle}</h2>
              <p className="text-xs text-muted-foreground">{interpolate(t.servers.setup.readyToDeploy, { host: serverHost })}</p>
            </div>
          </div>
          <div className="p-5 space-y-1">
            {components.map((comp) => (
              <ComponentRow key={comp.name} component={comp} />
            ))}
          </div>
        </div>
      )}

      {step === "installing" && <SetupLogs logs={streamLogs} />}

      {/* ── Action buttons ─────────────────────────────────────────────── */}
      {(done || (failed && streamDone)) && (
        <div className="flex items-center gap-3">
          <button
            onClick={onDone}
            className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-primary text-primary-foreground text-sm font-medium rounded-xl hover:bg-primary/90 transition-all"
          >
            <UiIcon name="check-circle" className="size-4" />
            {done ? t.servers.setup.doneGoToServers : t.servers.setup.goToServers}
          </button>
          {failed && failedCount > 0 && (
            <button
              onClick={onRetry}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-muted/50 text-foreground text-sm font-medium rounded-xl hover:bg-muted transition-colors"
            >
              <UiIcon name="x-circle" className="size-4" />
              {interpolate(t.servers.setup.retryFailed, { count: String(failedCount) })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
