import type { ComposeAdvanced, ComposeHealthcheck } from "./types";

const asIs = (value: string) => value;

/**
 * The Docker HEALTHCHECK a compose service declares, normalized to the shape
 * `service.advanced.healthcheck` stores and `toDockerHealthcheck` consumes.
 *
 * Shared for the same reason the mount fold is: there are two importers — the
 * API's YAML parser and the CLI's `docker compose config --format json` reader —
 * and the CLI one never read `healthcheck` at all, so a stack synced through
 * `openship service sync` deployed with no health check. Docker never marked
 * the container unhealthy and dependents gated on `service_healthy` had nothing
 * to wait for. Keeping one reader means both doors fold the block identically.
 *
 * `test` is reduced to the form the runtime re-wraps: a shell string (compose
 * `test: "…"` or the `CMD-SHELL` array form) or an argv array (the `CMD` array
 * form). `["NONE"]` and `disable: true` both collapse to `disable`. Durations
 * are kept as compose strings ("30s") — the runtime converts to nanoseconds at
 * container-create time.
 *
 * `interpolate` applies to the values compose leaves as `${VAR}` in a raw YAML
 * read; callers whose input is already resolved (`docker compose config`)
 * omit it.
 */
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
