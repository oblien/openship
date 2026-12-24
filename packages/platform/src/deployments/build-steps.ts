import type { LogEntry } from "@repo/core";

// Single source of truth for build-step ordering + progress, shared by
// session-manager (live SSE progress) and build.service (getBuildSessionStatus).
// Both previously kept hand-synced copies. STEP_INDEX must also match the
// frontend STEPS array (which prepends a "prepare" step).

export const STEP_INDEX: Record<string, number> = {
  prepare: 0,
  clone: 1,
  install: 2,
  build: 3,
  deploy: 4,
  verify: 5,
};

export const STEP_PROGRESS: Record<string, number> = {
  prepare: 3,
  clone: 10,
  install: 30,
  build: 55,
  deploy: 80,
  verify: 90,
};

export function progressForStep(step: string, stepStatus?: LogEntry["stepStatus"]): number {
  const base = STEP_PROGRESS[step] ?? 0;
  // 100% belongs to the terminal success event, after all bookkeeping settles.
  return stepStatus === "completed" ? Math.min(95, base + 10) : base;
}

/** The same measurements drive the live stream and a reopened deployment.
 * Parallel service steps belong to their service, not the deployment clock. */
export function recordPhaseTiming(
  started: Record<string, number>, durations: Record<string, number>, entry: LogEntry,
) {
  if (entry.serviceId || entry.serviceName) return;
  if (entry.phaseTiming) {
    const { phase, durationMs } = entry.phaseTiming;
    if (Number.isSafeInteger(durationMs) && durationMs >= 0) durations[phase] = durationMs;
  }
  const { step, stepStatus } = entry;
  if (!step || !stepStatus) return;
  const time = Date.parse(entry.timestamp);
  if (!Number.isFinite(time)) return;
  if (stepStatus === "running") {
    started[step] ??= time;
  } else {
    if (stepStatus !== "skipped" && started[step] !== undefined && time >= started[step]) {
      durations[step] = (durations[step] ?? 0) + time - started[step];
    }
    delete started[step];
  }
}
