import { Icon as UiIcon } from "@repo/ui/icons";
import { setupProgress, SetupProgressRows } from "./setup-progress";
import { SetupLogs } from "./setup-logs";
import type { SetupComponentProgress, SetupLogEvent } from "@/lib/api/system";
import { useI18n, interpolate } from "@/components/i18n-provider";

export function InstallingPanel({
  components,
  logs,
  serverHost,
  isDone,
  finalStatus,
  onDone,
  onRetry,
}: {
  components: SetupComponentProgress[];
  logs: SetupLogEvent[];
  serverHost: string;
  isDone: boolean;
  finalStatus: "completed" | "failed" | null;
  onDone: () => void;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const { installed, failedCount, total, percent } = setupProgress(components);

  return (
    <div className="space-y-4">
      {/* Progress card */}
      <div className="bg-card rounded-2xl border border-border/50">
        <div className="flex items-center gap-3 px-5 py-4 border-b border-border/50">
          <div
            className={`w-9 h-9 rounded-xl flex items-center justify-center ${
              isDone
                ? finalStatus === "completed"
                  ? "bg-success-bg"
                  : "bg-danger-bg"
                : "bg-primary/10"
            }`}
          >
            {isDone ? (
              finalStatus === "completed" ? (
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
              {isDone
                ? finalStatus === "completed"
                  ? t.servers.setup.setupComplete
                  : t.servers.setup.setupFinishedErrors
                : t.servers.setup.installingComponents}
            </h2>
            <p className="text-xs text-muted-foreground">
              {isDone
                ? interpolate(t.servers.setup.installedOf, {
                    count: String(installed),
                    total: String(total),
                    host: serverHost,
                  })
                : interpolate(t.servers.setup.settingUp, { host: serverHost })}
            </p>
          </div>
          {!isDone && (
            <span className="text-xs font-medium text-muted-foreground">
              {installed}/{total}
            </span>
          )}
        </div>

        {/* Progress bar */}
        {!isDone && (
          <div className="px-5 pt-3">
            <div className="h-1.5 bg-muted rounded-full overflow-hidden">
              <div
                className="h-full bg-primary rounded-full transition-all duration-500 ease-out"
                style={{ width: `${Math.max(percent, installed === 0 ? 2 : 0)}%` }}
              />
            </div>
          </div>
        )}

        <SetupProgressRows components={components} />
      </div>

      <SetupLogs logs={logs} initiallyExpanded />

      {/* Action buttons when done */}
      {isDone && (
        <div className="flex items-center gap-3">
          <button
            onClick={onDone}
            className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-primary text-primary-foreground text-sm font-medium rounded-xl hover:bg-primary/90 transition-all"
          >
            <UiIcon name="check-circle" className="size-4" />
            {finalStatus === "completed" ? t.servers.setup.doneGoToServers : t.servers.setup.goToServers}
          </button>
          {failedCount > 0 && (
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
