import {
  createTelemetry,
  parseTraceparent,
  type LogOptions,
  type TelemetrySpan,
  type TraceContext,
} from "bytesmap/events/server";
import {
  diagnosticContext,
  diagnosticProperty,
  errorReporter,
  setDiagnosticTelemetry,
  type DiagnosticTelemetry,
  type ErrorContext,
  type ErrorEvent,
} from "@repo/core/diagnostics";
import { currentErrorContext } from "@repo/core/diagnostics/node";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { EventFetch } from "bytesmap/events";
import { createPollMetrics } from "./bytesmap-polls";
import type { BytesMapTelemetryConfig } from "./bytesmap-telemetry-config";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";

// The SDK retains authentication, delivery limits, cancellation and response
// validation. Compress the serialized OTLP batch off the request path.
const compress = promisify(gzip);
const sendBatch: EventFetch = async (url, init = {}) => {
  const body = init.body;
  if (typeof body !== "string" || body.length < 4096) return fetch(url, init);
  const headers = new Headers(init.headers);
  if (headers.has("content-encoding")) return fetch(url, init);
  const packed = await compress(body, { level: 1 });
  init.signal?.throwIfAborted();
  headers.delete("content-length");
  headers.set("content-encoding", "gzip");
  return fetch(url, { ...init, headers, body: packed });
};

// Export operational metadata only. Detailed diagnostics and identity stay in OpenShip.
const fields = {
  source: "source",
  kind: "kind",
  component: "component",
  operation: "operation",
  requestId: "request_id",
  parentRequestId: "parent_request_id",
  errorId: "error_id",
  resourceType: "resource_type",
  statusCode: "status_code",
  method: "http_method",
  route: "http_route",
  attempt: "attempt",
  providerStatus: "provider_status",
  category: "error_category",
  handled: "handled",
  retryable: "retryable",
} as const;

const fieldEntries = Object.entries(fields);

type Dimensions = NonNullable<LogOptions["dimensions"]>;
function isCode(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
}

function attributes(context: ErrorContext): Dimensions {
  const safe = diagnosticContext(context);
  const result: Dimensions = {};
  for (const [name, key] of fieldEntries) {
    const value = safe[name as keyof ErrorContext];
    if (value !== undefined) result[key] = value;
  }
  if (safe.providerCode && isCode(safe.providerCode)) result.provider_code = safe.providerCode;
  if (safe.statusCode !== undefined) result.http_status_code = safe.statusCode;
  return result;
}

function correlation(context: ErrorContext): TraceContext | undefined {
  return parseTraceparent(
    `00-${context.traceId ?? ""}-${context.spanId ?? ""}-${(context.traceFlags ?? 0).toString(16).padStart(2, "0")}`,
  );
}

/** OpenShip policy and diagnostics mapping; BytesMap owns every telemetry provider and transport. */
export function createBytesMapTelemetry(
  config: BytesMapTelemetryConfig,
  version: string,
  testing: { allowPlaintextLoopback?: boolean } = {},
) {
  let closed = false;
  let exportFailures = 0;
  let nextWarning = 0;
  const warn = () => {
    exportFailures++;
    if (Date.now() < nextWarning) return;
    nextWarning = Date.now() + 60_000;
    // No reporter recursion, URLs, exporter exceptions, headers or sending keys.
    try {
      if (
        !process.stderr.destroyed &&
        !process.stderr.writableNeedDrain &&
        process.stderr.writableLength < 65_536
      )
        process.stderr.write(
          "[bytesmap] Telemetry export failed; bounded buffers may drop records. Local diagnostics remain available.\n",
        );
    } catch {
      /* diagnostics-ignore: an unavailable diagnostic stream must not recurse or break the exporter callback. */
    }
  };
  const telemetry = createTelemetry({
    endpoint: config.endpoint,
    dataset: config.dataset,
    token: config.token,
    service: "openship-api",
    version,
    instanceId: randomUUID(),
    environment: config.environment,
    sampleRate: config.sampleRate,
    logSampling: "independent",
    maxBufferBytes: 16 * 1024 * 1024,
    maxBatchEvents: 96,
    fetch: sendBatch,
    flushIntervalMs: 1000,
    requestTimeoutMs: 1500,
    maxAttempts: 1,
    onError: warn,
    ...(testing.allowPlaintextLoopback ? { allowPlaintextLoopback: true } : {}),
  });
  // bytesmap 0.1.5 may finish a flush while an automatically dispatched
  // span batch awaits acknowledgment. Check its own counter only on drain.
  async function waitForExports(deadline: number) {
    while (telemetry.events.pendingEvents) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("Telemetry flush timed out");
      await delay(Math.min(10, remaining));
    }
  }
  const polls = config.pollMode === "full" ? undefined : createPollMetrics(telemetry);
  // HTTP status belongs to request completion, not to errors handled along the way.
  const serverSpans = new WeakSet<TelemetrySpan>();
  const failures = new WeakSet<TelemetrySpan>();
  function markOperationFailed(span = telemetry.current()) {
    if (span && !serverSpans.has(span)) {
      failures.add(span);
      span.setStatus("error");
    }
  }
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();
  let cpu = process.cpuUsage();
  let measuredAt = performance.now();
  const observer: DiagnosticTelemetry = {
    start(context, options) {
      const name =
        context.operation ??
        (context.kind === "http"
          ? `${context.method ?? "HTTP"} ${context.route ?? "[unmatched]"}`
          : (context.component ?? context.kind ?? "operation"));
      const poll =
        options.kind === "client" && !options.root && !options.parent
          ? polls?.begin(context)
          : undefined;
      const span = telemetry.startSpan(name, {
        dimensions: poll?.parent ? {} : attributes(context),
        kind: options.kind,
        parent: options.parent
          ? (parseTraceparent(options.parent) ?? null)
          : options.root
            ? null
            : poll?.parent,
      });
      if (options.kind === "server") serverSpans.add(span);
      if (options.kind === "consumer" && name === "job-runner") polls?.register(span);
      let ended = false;
      return {
        correlation: span.context,
        run: span.run,
        end(context = {}, error) {
          if (ended) return;
          ended = true;
          try {
            if (span.context.traceFlags & 1) span.setDimensions(attributes(context));
            const status = context.statusCode ?? 0;
            const operationFailed =
              error !== undefined &&
              diagnosticProperty(error, "name") !== "AbortError" &&
              (options.kind !== "server" || status === 0);
            // Exception details come from the existing error reporter, once per observation.
            const failed = status >= 500 || operationFailed;
            if (failed) span.setStatus("error");
            if (poll && !closed) poll.finish(span, failed || failures.has(span));
          } finally {
            span.end();
          }
        },
      };
    },
    enrich(context) {
      telemetry.current()?.setDimensions(attributes(context));
    },
    event(name, supplied) {
      if (closed) return;
      const context = { ...currentErrorContext(), ...supplied };
      const failed = /\.(failed|unhealthy|unavailable|lost)$/.test(name);
      if (failed) markOperationFailed();
      telemetry.log(failed ? "error" : "info", name, {
        dimensions: { ...attributes(context), event_name: name },
      });
    },
    traceparent() {
      return telemetry.headers().get("traceparent") ?? undefined;
    },
  };
  function observeError(event: Readonly<ErrorEvent>) {
    const { source, kind, untrusted } = event.context;
    if (closed || untrusted || kind === "client") return;
    if (source && source !== "api" && source !== "worker") return;
    const context = correlation(event.context);
    const active = telemetry.current();
    if (
      active &&
      active.context.spanId === context?.spanId &&
      ["error", "fatal"].includes(event.severity)
    )
      markOperationFailed(active);
    // Error messages, stacks and causes can contain arbitrary application output.
    const code = event.error.code ?? event.context.code;
    telemetry.log(event.severity, `OpenShip ${event.category} error`, {
      context: context ?? null,
      timestamp: new Date(event.timestamp),
      dimensions: {
        ...attributes(event.context),
        event_name: "openship.error",
        observation_id: event.eventId,
        error_id: event.errorId,
        error_category: event.category,
        ...(code && isCode(code) ? { error_code: code } : {}),
      },
    });
  }
  let disconnect: (() => void) | undefined;
  return {
    observer,
    observeError,
    heartbeat() {
      if (closed) return;
      polls?.drain();
      const now = performance.now();
      const currentCpu = process.cpuUsage();
      const usedUs = currentCpu.user - cpu.user + currentCpu.system - cpu.system;
      cpu = currentCpu;
      const memory = process.memoryUsage();
      telemetry.log("info", "openship.control_plane.heartbeat", {
        context: null,
        dimensions: {
          event_name: "openship.control_plane.heartbeat",
          uptime_seconds: Math.round(process.uptime()),
          memory_rss_mb: memory.rss / 1_048_576,
          heap_used_mb: memory.heapUsed / 1_048_576,
          cpu_percent: usedUs / Math.max(1, now - measuredAt) / 10,
          event_loop_p95_ms: eventLoop.percentile(95) / 1_000_000,
          export_failures: exportFailures,
        },
      });
      measuredAt = now;
      eventLoop.reset();
    },
    install() {
      if (closed || disconnect) return;
      const stopTracing = setDiagnosticTelemetry(observer);
      const stopErrors = errorReporter.setObserver(observeError);
      disconnect = () => {
        stopTracing();
        stopErrors();
      };
    },
    async flush(timeoutMillis = 2000) {
      polls?.drain();
      const deadline = performance.now() + timeoutMillis;
      await telemetry.flush({ timeoutMillis });
      await waitForExports(deadline);
    },
    async close(timeoutMillis = 2000) {
      if (closed) return;
      closed = true;
      disconnect?.();
      try {
        polls?.drain();
        const deadline = performance.now() + timeoutMillis;
        await telemetry.close();
        await waitForExports(deadline);
      } finally {
        eventLoop.disable();
      }
    },
    status: () => ({ enabled: !closed, exportFailures }),
  };
}

export type BytesMapTelemetry = ReturnType<typeof createBytesMapTelemetry>;
