import { Icon as UiIcon } from "@repo/ui/icons";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import type { SetupLogEvent } from "@/lib/api/system";

function LogLine({ entry }: { entry: SetupLogEvent }) {
  return (
    <div className="flex gap-2 text-xs font-mono leading-5">
      <span className="text-muted-foreground/50 shrink-0 select-none">
        {entry.component}
      </span>
      <span
        className={
          entry.level === "error"
            ? "text-danger"
            : entry.level === "warn"
              ? "text-warning"
              : "text-foreground/70"
        }
      >
        {entry.message}
      </span>
    </div>
  );
}

export function SetupLogs({ logs, initiallyExpanded = false }: {
  logs: SetupLogEvent[];
  initiallyExpanded?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const logEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (expanded) logEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs.length, expanded]);

  return (
    <div className="bg-card rounded-2xl border border-border/50">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(open => !open)}
        className={`flex items-center gap-2 w-full px-5 py-3 text-start hover:bg-muted/30 transition-colors ${expanded ? "rounded-t-2xl" : "rounded-2xl"}`}
      >
        {expanded ? (
          <UiIcon name="chevron-down" className="size-4 text-muted-foreground" />
        ) : (
          <UiIcon name="chevron-right" className="size-4 text-muted-foreground rtl:rotate-180" />
        )}
        <span className="text-sm font-medium text-foreground">
          {t.servers.setup.installLogs}
        </span>
        <span className="text-xs text-muted-foreground">
          ({logs.length} {logs.length === 1 ? t.servers.setup.line : t.servers.setup.lines})
        </span>
      </button>

      {expanded && (
        <div className="border-t border-border/50">
          <div className="max-h-[400px] overflow-y-auto p-4 bg-muted/20 rounded-b-2xl">
            {logs.length === 0 ? (
              <p className="text-xs text-muted-foreground text-center py-4">
                {t.servers.setup.waitingForOutput}
              </p>
            ) : (
              <div className="space-y-0.5">
                {logs.map((entry, i) => (
                  <LogLine key={i} entry={entry} />
                ))}
                <div ref={logEndRef} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
