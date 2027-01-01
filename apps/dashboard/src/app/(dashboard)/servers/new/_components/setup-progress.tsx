import { Icon as UiIcon } from "@repo/ui/icons";
import { useI18n } from "@/components/i18n-provider";
import type { SetupComponentProgress } from "@/lib/api/system";

export function setupProgress(components: SetupComponentProgress[]) {
  const installed = components.filter(c => c.status === "installed").length;
  const failedCount = components.filter(c => c.status === "failed").length;
  const total = components.length;
  const percent = total ? Math.round(((installed + failedCount) / total) * 100) : 0;
  return { installed, failedCount, total, percent };
}

export function SetupProgressRows({ components }: { components: SetupComponentProgress[] }) {
  const { t } = useI18n();
  const labels = t.servers.setup;
  const states = {
    installing: {
      icon: <UiIcon name="spinner" className="size-4 text-primary animate-spin" />,
      badge: "bg-primary/10 text-primary",
      label: labels.statusInstalling,
    },
    installed: {
      icon: <UiIcon name="check-circle" className="size-4 text-success" />,
      badge: "bg-success-bg text-success",
      label: labels.statusDone,
    },
    failed: {
      icon: <UiIcon name="x-circle" className="size-4 text-danger" />,
      badge: "bg-danger-bg text-danger",
      label: labels.statusFailed,
    },
    pending: {
      icon: <div className="size-4 rounded-full border-2 border-border/50" />,
      badge: "bg-muted text-muted-foreground",
      label: labels.statusWaiting,
    },
  };

  return (
    <div className="p-5 pt-3 space-y-0.5">
      {components.map(({ name, status, label }) => {
        // A running server can stream a newer status than this dashboard knows.
        const state = Object.hasOwn(states, status) ? states[status as keyof typeof states] : states.pending;
        return (
          <div key={name} className="flex items-center gap-3 py-2 px-3 rounded-lg">
            <div className="shrink-0">{state.icon}</div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-foreground">{label}</p>
            </div>
            <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${state.badge}`}>{state.label}</span>
          </div>
        );
      })}
    </div>
  );
}
