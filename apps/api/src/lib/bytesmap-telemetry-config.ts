import type { DashboardRuntimeTargetId } from "@repo/core";

export interface BytesMapTelemetryConfig {
  endpoint: string;
  dataset: string;
  token: string;
  sampleRate: number;
  pollMode?: "compact" | "full";
  environment: string;
}

export interface BytesMapTelemetryEnvironment {
  CLOUD_MODE?: boolean;
  DEPLOY_MODE?: string;
  OPENSHIP_BYTESMAP_ENABLED?: boolean;
  OPENSHIP_BYTESMAP_ENDPOINT?: string;
  OPENSHIP_BYTESMAP_DATASET?: string;
  OPENSHIP_BYTESMAP_TOKEN?: string;
  OPENSHIP_BYTESMAP_SAMPLE_RATE?: number | string;
  OPENSHIP_BYTESMAP_POLL_MODE?: string;
  OPENSHIP_BYTESMAP_ENVIRONMENT?: string;
  NODE_ENV?: string;
}

/** Check this process’s own target. A connected installation can also point at Cloud. */
export function resolveBytesMapTelemetry(
  input: BytesMapTelemetryEnvironment,
  target: DashboardRuntimeTargetId,
): BytesMapTelemetryConfig | null {
  // A copied production environment must never turn on export in dev:saas.
  const localTest = target === "local-saas" && input.OPENSHIP_BYTESMAP_ENVIRONMENT === "local-saas";
  if (
    (target !== "cloud-saas" && !localTest) ||
    input.CLOUD_MODE !== true ||
    input.DEPLOY_MODE !== "cloud" ||
    input.OPENSHIP_BYTESMAP_ENABLED !== true
  )
    return null;
  const endpoint = new URL(input.OPENSHIP_BYTESMAP_ENDPOINT ?? "");
  const dataset = input.OPENSHIP_BYTESMAP_DATASET?.trim() ?? "";
  const token = input.OPENSHIP_BYTESMAP_TOKEN?.trim() ?? "";
  const suppliedRate = input.OPENSHIP_BYTESMAP_SAMPLE_RATE;
  const sampleRate =
    typeof suppliedRate === "string" && !suppliedRate.trim() ? NaN : Number(suppliedRate ?? 1);
  const environment = input.OPENSHIP_BYTESMAP_ENVIRONMENT ?? input.NODE_ENV ?? "production";
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== "/" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(dataset) ||
    !/^\S{16,512}$/.test(token) ||
    !Number.isFinite(sampleRate) ||
    sampleRate < 0 ||
    sampleRate > 1
  ) {
    throw new Error(
      "BytesMap telemetry requires an HTTPS ingestion origin, dataset UUID, server sending key and sample rate between zero and one.",
    );
  }
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(environment))
    throw new Error("BytesMap telemetry environment must be a short environment label.");
  const pollMode = input.OPENSHIP_BYTESMAP_POLL_MODE ?? "compact";
  if (pollMode !== "compact" && pollMode !== "full")
    throw new Error("BytesMap poll mode must be compact or full.");
  return { endpoint: endpoint.origin, dataset, token, sampleRate, environment, pollMode };
}
