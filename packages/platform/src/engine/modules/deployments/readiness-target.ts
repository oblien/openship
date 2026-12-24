import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { RuntimeAdapter } from "@repo/adapters";

interface ReadinessTargetOptions {
  runtime: RuntimeAdapter;
  containerId: string;
  primaryPort: number;
  probePort?: number;
  requireContainerAddress?: boolean;
}

/** Resolve the address the deployment host can actually dial for readiness. */
export async function resolveReadinessTarget(
  options: ReadinessTargetOptions,
): Promise<{ host: string; port: number } | null> {
  const containerPort = options.probePort ?? options.primaryPort;
  if (options.runtime.name === "bare") {
    return { host: "127.0.0.1", port: containerPort };
  }

  try {
    const info = await options.runtime.getContainerInfo(options.containerId);
    if (options.requireContainerAddress && info?.status !== "running") return null;
    // `readiness.port` names a workload/container port. The primary container
    // port is published on the host port, even when it was explicitly selected.
    if (info?.hostPort && containerPort === options.primaryPort) {
      return { host: "127.0.0.1", port: info.hostPort };
    }
    if (options.runtime.supports("containerIp")) {
      const ip = await options.runtime.getContainerIp(options.containerId);
      if (ip) return { host: ip, port: containerPort };
    }
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/deployments/readiness-target");
    // The readiness gate reports the exact fallback address if this also fails.
  }

  // An unrelated process can listen on the same numeric port on the host.
  if (options.requireContainerAddress) return null;
  return { host: "127.0.0.1", port: containerPort };
}
