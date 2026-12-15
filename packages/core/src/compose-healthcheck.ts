import type { ComposeAdvanced, ComposeHealthcheck } from "./types";

const asIs = (value: string) => value;

/** Normalize a Docker healthcheck for both YAML and resolved Compose JSON.
 * Only YAML needs interpolation. Keep durations as strings until container creation. */
export function readComposeHealthcheckConfig(
  raw: unknown,
  interpolate: (value: string) => string = asIs,
): {
  config: Pick<ComposeAdvanced, "healthcheck">;
  issues: { field: string; reason: string; blocking?: boolean }[];
} {
  const config: Pick<ComposeAdvanced, "healthcheck"> = {};
  if (!raw || typeof raw !== "object") return { config, issues: [] };
  const h = raw as Record<string, unknown>;
  const result: ComposeHealthcheck = {};

  if (h.disable === true) result.disable = true;

  const rawTest = h.test;
  if (typeof rawTest === "string") {
    result.test = interpolate(rawTest);
  } else if (Array.isArray(rawTest)) {
    const parts = rawTest.map((p) => interpolate(String(p)));
    const head = parts[0];
    if (head === "NONE") {
      result.disable = true;
    } else if (head === "CMD-SHELL") {
      result.test = parts.slice(1).join(" ");
    } else if (head === "CMD") {
      result.test = parts.slice(1);
    } else {
      result.test = parts;
    }
  }

  const dur = (v: unknown): string | undefined =>
    typeof v === "string" ? interpolate(v) : typeof v === "number" ? String(v) : undefined;

  const interval = dur(h.interval);
  if (interval) result.interval = interval;
  const timeout = dur(h.timeout);
  if (timeout) result.timeout = timeout;
  const startPeriod = dur(h.start_period);
  if (startPeriod) result.startPeriod = startPeriod;

  if (typeof h.retries === "number" && Number.isInteger(h.retries) && h.retries >= 0) {
    result.retries = h.retries;
  } else if (typeof h.retries === "string") {
    const n = Number(interpolate(h.retries));
    if (Number.isInteger(n) && n >= 0) result.retries = n;
  }

  if (Object.keys(result).length > 0) config.healthcheck = result;
  return { config, issues: [] };
}
