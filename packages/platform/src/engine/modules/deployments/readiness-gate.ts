/**
 * Shared deployment verification policy for single apps and Compose services.
 * Container deployments always get a startup watch (Cloud, self-hosted, and
 * remote alike — a restart loop is a failed deploy on every target). TCP/HTTP
 * probes are optional unless the deployment requires an HTTP response.
 */

import type { RuntimeAdapter } from "@repo/adapters";
import { SYSTEM } from "@repo/core";
import type { OpenshipReadiness, OpenshipReadinessFailureAction } from "@repo/core";

export interface ResolvedReadinessGate {
  /** TCP/HTTP readiness probe against the app's port. */
  probe: {
    enabled: boolean;
    /** A mandatory probe must reach the actual candidate. */
    required?: boolean;
    /** Require an HTTP GET here to answer <500; undefined ⇒ bare TCP accept. */
    path?: string;
    /** Explicit override; undefined ⇒ probe whatever port the deploy published. */
    port?: number;
    timeoutMs: number;
    intervalMs: number;
  };
  /** Runtime-level watch for a restart loop (works on remote/SSH targets too). */
  stabilization: {
    enabled: boolean;
    required: boolean;
    windowMs: number;
    /** Startup failures are independent of custom probe failures. */
    onFailure: OpenshipReadinessFailureAction;
  };
  /** Failure policy for the optional TCP/HTTP probe. */
  onFailure: OpenshipReadinessFailureAction;
  /** True when at least one check is enabled — i.e. the pipeline needs a gate at all. */
  active: boolean;
}

/** Seconds → ms, ignoring anything non-finite or non-positive. */
function secondsToMs(seconds: number | undefined, fallbackMs: number): number {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.round(seconds * 1000)
    : fallbackMs;
}

/** Resolve optional probes and the target's minimum startup verification. */
export function resolveReadinessGate(
  config: OpenshipReadiness | null | undefined,
  target?: {
    runtime: Pick<RuntimeAdapter, "supports">;
    cloudHosted: boolean;
    staticFiles?: boolean;
    /** A Docker port proxy can accept TCP while the candidate app is crashing. */
    requireHttp?: boolean;
  },
): ResolvedReadinessGate {
  const requireHttp = target?.requireHttp === true;
  const probeEnabled = requireHttp || config?.enabled === true;
  const probe = requireHttp && !config?.enabled ? undefined : config;
  // The same capability drives single apps and Compose. Cloud also requires
  // the watch when a particular workspace cannot provide an inspection.
  const required = !!target && !target.staticFiles &&
    (target.cloudHosted || target.runtime.supports("stabilityProbe"));
  const stabilizationEnabled = !target?.staticFiles && (required || config?.stabilization === true);
  const onFailure = requireHttp || config?.onFailure === "fail" ? "fail" : "warn";
  const requestedWindow = secondsToMs(
    config?.stabilizationSeconds,
    SYSTEM.DEPLOYMENTS.STABILIZE_WINDOW_MS,
  );
  return {
    probe: {
      enabled: probeEnabled,
      ...(requireHttp && { required: true }),
      path: probe?.path?.trim() || (requireHttp ? "/" : undefined),
      port: typeof probe?.port === "number" && probe.port > 0 ? probe.port : undefined,
      timeoutMs: secondsToMs(probe?.timeoutSeconds, SYSTEM.DEPLOYMENTS.READINESS_TIMEOUT_MS),
      intervalMs: SYSTEM.DEPLOYMENTS.READINESS_INTERVAL_MS,
    },
    stabilization: {
      enabled: stabilizationEnabled,
      required,
      windowMs: required
        ? Math.max(SYSTEM.DEPLOYMENTS.STABILIZE_WINDOW_MS, requestedWindow)
        : requestedWindow,
      onFailure: required ? "fail" : onFailure,
    },
    // Optional probes retain their configured warning/failure policy.
    onFailure,
    active: probeEnabled || stabilizationEnabled,
  };
}

/**
 * Run an ACTIVE gate and apply its failure policy.
 *
 * The effects are injected so the ordering and the warn-vs-fail decision — the
 * parts that decide whether a deploy lives or dies — are testable without a
 * runtime, a container, or a socket.
 *
 * Each check uses its own failure policy. A veto is what
 * runDeployPipeline turns into a failed deploy plus a revert to the previous
 * deployment. Otherwise it reports through `onWarn` and returns normally, leaving
 * the deploy live.
 */
export async function runReadinessGate(opts: {
  gate: ResolvedReadinessGate;
  /** Watch the workload for a restart loop; failure detail or null. Omit when there's nothing to watch. */
  stabilize?: (windowMs: number) => Promise<string | null>;
  /** Dial the workload; failure detail or null. Omit when it isn't reachable from here. */
  probe?: () => Promise<string | null>;
  /** Why `probe` is missing even though it's enabled — logged so a skip is never silent. */
  probeSkippedReason?: string;
  onWarn: (detail: string) => void;
  log: (message: string, level?: "info" | "warn") => void;
}): Promise<void> {
  const { gate, stabilize, probe, probeSkippedReason, onWarn, log } = opts;
  if (!gate.active) return;

  const failures: string[] = [];

  if (gate.stabilization.enabled && stabilize) {
    const detail = await stabilize(gate.stabilization.windowMs);
    if (detail) {
      if (gate.stabilization.onFailure === "fail") throw new Error(detail);
      failures.push(detail);
    }
  }

  // Skip the probe once stabilization already failed: dialing a port on a workload
  // we know is bouncing just adds a full timeout to a verdict that's already in.
  if (gate.probe.enabled && failures.length === 0) {
    if (!probe) {
      if (probeSkippedReason) log(probeSkippedReason, "warn");
    } else {
      const detail = await probe();
      if (detail) failures.push(detail);
    }
  }

  if (failures.length === 0) return;
  const detail = failures.join("\n");
  if (gate.onFailure === "fail") throw new Error(detail);
  log(
    "Health check reported a problem, but this project's health check is set to warn — " +
      "the deploy stays live and is flagged for review.",
    "warn",
  );
  onWarn(detail);
}
