import type { Telemetry, TelemetrySpan } from "bytesmap/events/server";
import type { ErrorContext } from "@repo/core/diagnostics";

type Read = "oblien.request" | "oblien.billing";
type Counts = {
  calls: number;
  errors: number;
  detailed: number;
  slow: number;
  total: number;
  max: number;
};
const SLOW_MS = 1000;

/**
 * Only direct GETs from scheduled workers can be compacted. The root span is
 * already the lifecycle owner, so no trace IDs, tenant keys or timers are kept.
 * Counts are by completion time and include the reads retained in detail.
 */
export function createPollMetrics(telemetry: Telemetry) {
  const jobs = new WeakMap<TelemetrySpan, Record<Read, number>>();
  const windows = new Map<Read, Counts>();

  return {
    register(job: TelemetrySpan) {
      jobs.set(job, { "oblien.request": 0, "oblien.billing": 0 });
    },
    begin(context: ErrorContext) {
      const op = context.operation;
      if (
        context.method !== "GET" ||
        context.source !== "worker" ||
        context.requestId ||
        context.deploymentId ||
        context.runId ||
        (op !== "oblien.request" && op !== "oblien.billing")
      )
        return;
      const parent = telemetry.current();
      if (!parent || !(parent.context.traceFlags & 1)) return;
      const budget = jobs.get(parent);
      if (!budget) return;

      // Preserve the first few reads per operation, then one per 128 on long jobs.
      const index = ++budget[op];
      const detailed = index <= 4 || index % 128 === 0;
      const start = performance.now();
      return {
        // Use the SDK's parent-based sampler, including its propagation and
        // context cleanup. Only the polling child changes its recording flag.
        parent: detailed
          ? undefined
          : { ...parent.context, traceFlags: parent.context.traceFlags & ~1 },
        finish(span: TelemetrySpan, failed: boolean) {
          const elapsed = Math.max(0, performance.now() - start);
          const slow = elapsed >= SLOW_MS;
          let row = windows.get(op);
          if (!row) {
            row = { calls: 0, errors: 0, detailed: 0, slow: 0, total: 0, max: 0 };
            windows.set(op, row);
          }
          row.calls++;
          row.errors += Number(failed);
          row.slow += Number(slow);
          row.detailed += Number(detailed);
          row.total += elapsed;
          row.max = Math.max(row.max, elapsed);
          if (!detailed && (failed || slow)) {
            const event = failed ? "openship.poll.failed" : "openship.poll.slow";
            telemetry.log("warn", event, {
              context: span.context,
              dimensions: {
                event_name: event,
                operation: op,
                http_method: "GET",
                poll_ms: elapsed,
              },
            });
          }
        },
      };
    },
    drain() {
      for (const [operation, row] of windows) {
        telemetry.log("info", "openship.poll.window", {
          context: null,
          dimensions: {
            event_name: "openship.poll.window",
            operation,
            http_method: "GET",
            poll_count: row.calls,
            poll_errors: row.errors,
            poll_detailed: row.detailed,
            poll_slow: row.slow,
            poll_total_ms: row.total,
            poll_max_ms: row.max,
          },
        });
      }
      windows.clear();
    },
  };
}
