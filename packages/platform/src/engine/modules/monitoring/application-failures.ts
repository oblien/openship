import { diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { safeErrorMessage, withTimeout, type LogEntry } from "@repo/core";
import type { RuntimeAdapter } from "@repo/adapters";
import { mapWithLimit } from "@repo/platform/engine/lib/map-with-limit";
import {
  applicationFailureCheck,
  notifyApplicationFailure,
} from "@repo/platform/engine/modules/notifications/application-failure";

const WINDOW_MS = 5 * 60_000;
const QUIET_PERIOD_MS = 15 * 60_000;
const WARN_THRESHOLD = 3;
const MAX_FUTURE_SKEW_MS = 60_000;
const MAX_LINE_LENGTH = 512;
const LOG_TAIL = 500;
const CALL_TIMEOUT_MS = 5_000;
const GROUP_DEADLINE_MS = 20_000;
const CONCURRENCY = 4;
const MAX_CONTAINERS_PER_SERVER = 60;
const MAX_GROUPS_PER_PROJECT = 64;
const MAX_STATE_ENTRIES = 2_000;
const LOG_COMPONENT = "platform/engine/modules/monitoring/application-failures";

// Accepts Docker RFC3339Nano, ISO milliseconds, whole seconds, and explicit offsets.
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const JOURNEY_RE =
  /^(?:[A-Z]{2,12} \/[/a-zA-Z0-9_.:{}\[\]$()-]{0,159}|[/a-zA-Z0-9_.:{}\[\]$()-]{1,160})$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,47}$/;

export type ParsedApplicationFailure = { level: "warn" | "error"; journey: string; code: string };
export type ApplicationFailureGroup = ParsedApplicationFailure & {
  count: number;
  latestEventAtMs: number;
};
export type ApplicationFailureProjectTarget = {
  organizationId: string;
  projectId: string;
  projectSlug?: string;
  projectName?: string;
  deploymentId: string;
  environmentType?: string | null;
  deploymentEnvironment?: string | null;
  containerIds: string[];
};

const SUPPRESSED = new Map<string, number>();

function reportFailure(summary: string, err: unknown): void {
  errorDiagnostics.error(
    LOG_COMPONENT,
    `[application-failures] ${summary}: ${safeErrorMessage(err)}`,
    err,
  );
}

export function parseLogTimestampMs(timestamp: unknown): number | null {
  if (typeof timestamp !== "string" || !RFC3339_RE.test(timestamp)) return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

export function parseApplicationFailureLine(message: unknown): ParsedApplicationFailure | null {
  if (typeof message !== "string") return null;
  const line = message.endsWith("\r") ? message.slice(0, -1) : message;
  if (!line || line.length > MAX_LINE_LENGTH || !line.startsWith("{") || !line.endsWith("}"))
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  if (
    Object.keys(row).length !== 4 ||
    !Object.hasOwn(row, "openship") ||
    !Object.hasOwn(row, "level") ||
    !Object.hasOwn(row, "journey") ||
    !Object.hasOwn(row, "code")
  )
    return null;
  if (row.openship !== "application.failure" || (row.level !== "warn" && row.level !== "error"))
    return null;
  if (typeof row.journey !== "string" || typeof row.code !== "string") return null;
  if (row.journey.includes("://") || !JOURNEY_RE.test(row.journey) || !CODE_RE.test(row.code))
    return null;
  return { level: row.level, journey: row.journey, code: row.code };
}

export function isProductionApplicationTarget(target: {
  environmentType?: string | null;
  deploymentEnvironment?: string | null;
}): boolean {
  return (
    (target.environmentType ?? "production") === "production" &&
    (target.deploymentEnvironment ?? "production") === "production"
  );
}

export function collectApplicationFailures(
  entries: ReadonlyArray<Pick<LogEntry, "timestamp" | "message">>,
  nowMs: number,
  maxGroups = MAX_GROUPS_PER_PROJECT,
): ApplicationFailureGroup[] {
  const minTs = nowMs - WINDOW_MS;
  const maxTs = nowMs + MAX_FUTURE_SKEW_MS;
  const groups = new Map<string, ApplicationFailureGroup>();
  for (const entry of entries) {
    const parsed = parseApplicationFailureLine(entry.message);
    if (!parsed) continue;
    const ts = parseLogTimestampMs(entry.timestamp);
    if (ts === null || ts < minTs || ts > maxTs) continue;
    const eventAtMs = Math.min(ts, nowMs);
    const key = `${parsed.level}\0${parsed.journey}\0${parsed.code}`;
    const prev = groups.get(key);
    if (prev) {
      prev.count++;
      if (eventAtMs > prev.latestEventAtMs) prev.latestEventAtMs = eventAtMs;
    } else {
      groups.set(key, { ...parsed, count: 1, latestEventAtMs: eventAtMs });
    }
  }
  return [...groups.values()]
    .filter((group) => group.count >= (group.level === "error" ? 1 : WARN_THRESHOLD))
    .sort((a, b) =>
      a.level !== b.level
        ? a.level === "error"
          ? -1
          : 1
        : b.count - a.count ||
          b.latestEventAtMs - a.latestEventAtMs ||
          a.journey.localeCompare(b.journey) ||
          a.code.localeCompare(b.code),
    )
    .slice(0, Math.max(0, maxGroups));
}

export function pruneApplicationFailureState(
  nowMs: number,
  shouldRemoveProject?: (projectId: string) => boolean,
  state = SUPPRESSED,
): void {
  for (const [key, lastEventAtMs] of state) {
    if (nowMs - lastEventAtMs >= QUIET_PERIOD_MS || shouldRemoveProject?.(key.split("\0")[1]!)) {
      state.delete(key);
    }
  }
}

export async function scanServerGroupApplicationFailures(opts: {
  runtime: Pick<RuntimeAdapter, "getRuntimeLogs">;
  targets: readonly ApplicationFailureProjectTarget[];
  nowMs?: number;
  remainingMs?: number;
  state?: Map<string, number>;
  maxEntries?: number;
  maxContainers?: number;
  logTail?: number;
  isEnabled?: ReturnType<typeof applicationFailureCheck>;
  notify?: (failure: Parameters<typeof notifyApplicationFailure>[0]) => Promise<boolean | void>;
}): Promise<void> {
  const timeoutMs = Math.min(GROUP_DEADLINE_MS, opts.remainingMs ?? GROUP_DEADLINE_MS);
  if (timeoutMs <= 0) return;
  const nowMs = opts.nowMs ?? Date.now();
  const state = opts.state ?? SUPPRESSED;
  const maxEntries = Math.max(1, opts.maxEntries ?? MAX_STATE_ENTRIES);
  const maxContainers = Math.max(0, opts.maxContainers ?? MAX_CONTAINERS_PER_SERVER);
  const logTail = Math.max(1, opts.logTail ?? LOG_TAIL);
  const notify = opts.notify ?? notifyApplicationFailure;

  pruneApplicationFailureState(nowMs, undefined, state);
  if (typeof opts.runtime.getRuntimeLogs !== "function") return;
  const eligible = opts.targets
    .filter(isProductionApplicationTarget)
    .map((target) => ({
      ...target,
      containerIds: [...new Set(target.containerIds.filter(Boolean))],
    }))
    .filter((target) => target.containerIds.length > 0);
  if (eligible.length === 0) return;
  const isEnabled =
    opts.isEnabled ?? applicationFailureCheck(eligible.map((target) => target.projectId));

  let abandoned = false;
  const work = async () => {
    const enabled: ApplicationFailureProjectTarget[] = [];
    await mapWithLimit(eligible, CONCURRENCY, async (target) => {
      if (abandoned) return;
      try {
        const optedIn = await withTimeout(
          isEnabled(target.organizationId, target.projectId),
          CALL_TIMEOUT_MS,
          "opt-in check timed out",
        );
        if (!abandoned && optedIn) enabled.push(target);
      } catch (err) {
        if (!abandoned)
          reportFailure(`opt-in check failed for ${target.projectSlug ?? target.projectId}`, err);
      }
    });

    if (abandoned) return;
    const reads: {
      batch: { target: ApplicationFailureProjectTarget; entries: LogEntry[]; pending: number };
      containerId: string;
    }[] = [];
    for (const target of enabled) {
      const ids = target.containerIds.slice(0, maxContainers - reads.length);
      const batch = { target, entries: [] as LogEntry[], pending: ids.length };
      for (const containerId of ids) reads.push({ batch, containerId });
      if (reads.length === maxContainers) break;
    }

    await mapWithLimit(reads, CONCURRENCY, async ({ batch, containerId }) => {
      if (abandoned) return;
      const { target, entries } = batch;
      try {
        const rows = await withTimeout(
          opts.runtime.getRuntimeLogs(containerId, logTail),
          CALL_TIMEOUT_MS,
          "log read timed out",
        );
        if (!abandoned && Array.isArray(rows)) {
          entries.push(...(rows.length > logTail ? rows.slice(-logTail) : rows));
        }
      } catch (err) {
        if (!abandoned)
          reportFailure(
            `log read failed for ${target.projectSlug ?? target.projectId}/${containerId}`,
            err,
          );
      }
      if (abandoned || --batch.pending > 0) return;
      const groups = collectApplicationFailures(entries, nowMs);
      entries.length = 0;
      for (const group of groups) {
        if (abandoned) return;
        const key = [
          target.organizationId,
          target.projectId,
          target.deploymentId,
          group.level,
          group.journey,
          group.code,
        ].join("\0");
        const prev = state.get(key);
        if (prev !== undefined && nowMs - prev < QUIET_PERIOD_MS) {
          state.delete(key);
          state.set(key, Math.max(prev, group.latestEventAtMs));
          continue;
        }
        try {
          const queued = await notify({
            organizationId: target.organizationId,
            projectId: target.projectId,
            deploymentId: target.deploymentId,
            projectName: target.projectName,
            ...group,
          });
          if (queued === false) continue;
          state.delete(key);
          if (state.size >= maxEntries) pruneApplicationFailureState(nowMs, undefined, state);
          while (state.size >= maxEntries) {
            const oldest = state.keys().next().value;
            if (oldest === undefined) break;
            state.delete(oldest);
          }
          state.set(key, group.latestEventAtMs);
        } catch (err) {
          reportFailure(`notification failed for ${target.projectSlug ?? target.projectId}`, err);
        }
      }
    });
  };

  try {
    await withTimeout(work(), timeoutMs, "application failure log scan timed out");
  } catch (err) {
    abandoned = true;
    reportFailure("group scan aborted", err);
  }
}
