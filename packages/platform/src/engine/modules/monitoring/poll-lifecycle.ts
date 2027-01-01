import type { JobSummary } from "../../lib/system-jobs";

// Closing this process is distinct from disabling events or moving an instance.
// Only background observations stop early. Customer operations drain normally.
let stopping = false;
export function beginMonitoringShutdown(): void {
  stopping = true;
}

export function monitoringStopping(): boolean {
  return stopping;
}

export function __resetMonitoringShutdown(): void {
  stopping = false;
}

/** A delayed tick cannot recover a past observation. Do not queue another
 * fleet pass behind one still running in this controller. Each job has its
 * own gate. Targeted requests and container events keep their own ordering. */
export function fleetPoll(run: () => Promise<JobSummary>): () => Promise<JobSummary> {
  let active = false;
  return async () => {
    if (stopping) return { skipped: "controller stopping" };
    if (active) return { skipped: "previous poll in progress" };
    active = true;
    try {
      const summary = await run();
      return stopping ? { ...summary, interrupted: 1 } : summary;
    } finally {
      active = false;
    }
  };
}
