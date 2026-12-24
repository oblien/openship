import { diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { safeErrorMessage, withTimeout, type LogEntry } from "@repo/core";
import type { RuntimeAdapter } from "@repo/adapters";
import { mapWithLimit } from "@repo/platform/engine/lib/map-with-limit";
import {
  applicationFailureCheck,
  compareCodeUnits,
  loadRecentApplicationFailureState,
  notifyApplicationFailure,
  type RecentApplicationFailureRecord,
} from "@repo/platform/engine/modules/notifications/application-failure";

const WINDOW_MS = 5 * 60_000;
const BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000] as const;
// Must exceed max backoff so a streak-3 entry does not reset before its 4h window ends.
const STREAK_RESET_MS = 8 * 60 * 60_000;
// Cover the full max-backoff cadence so steady-state streak-3 alerts stay hydrated across restarts.
const HYDRATION_LOOKBACK_MS = BACKOFF_MS.length * STREAK_RESET_MS;
// Fan-out rows from one transaction share a tight non-sliding timestamp window.
const FANOUT_DEDUPE_MS = 5_000;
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

export type ApplicationFailureSuppressionEntry = {
  /** Only a successfully queued alert starts the next reminder interval. */
  lastNotifiedAtMs: number;
  /** Matching logs refresh activity for the quiet reset, never the reminder deadline. */
  lastEventAtMs: number;
  streak: number;
};

const SUPPRESSED = new Map<string, ApplicationFailureSuppressionEntry>();
const HYDRATED_ORGS_BY_STATE = new WeakMap<
  Map<string, ApplicationFailureSuppressionEntry>,
  Set<string>
>();
const HYDRATION_IN_FLIGHT_BY_STATE = new WeakMap<
  Map<string, ApplicationFailureSuppressionEntry>,
  Map<string, Promise<void>>
>();

function getOrCreateForState<T>(
  cache: WeakMap<Map<string, ApplicationFailureSuppressionEntry>, T>,
  state: Map<string, ApplicationFailureSuppressionEntry>,
  create: () => T,
): T {
  let value = cache.get(state);
  if (value === undefined) {
    value = create();
    cache.set(state, value);
  }
  return value;
}

function backoffMsForStreak(streak: number): number {
  return BACKOFF_MS[Math.min(Math.max(0, streak - 1), BACKOFF_MS.length - 1)]!;
}

function nextStreak(prev: ApplicationFailureSuppressionEntry | undefined, nowMs: number): number {
  return prev && nowMs - prev.lastEventAtMs < STREAK_RESET_MS
    ? Math.min(prev.streak + 1, BACKOFF_MS.length)
    : 1;
}

// An in-memory alert can also appear in history after a failed lookup recovers.
// Keep each clock independently and never count the same alert twice.
function mergeSuppression(
  current: ApplicationFailureSuppressionEntry | undefined,
  next: ApplicationFailureSuppressionEntry,
): ApplicationFailureSuppressionEntry {
  if (!current) return next;
  return {
    lastNotifiedAtMs: Math.max(current.lastNotifiedAtMs, next.lastNotifiedAtMs),
    lastEventAtMs: Math.max(current.lastEventAtMs, next.lastEventAtMs),
    streak: Math.max(current.streak, next.streak),
  };
}

function suppressionKey(
  organizationId: string,
  projectId: string,
  group: ParsedApplicationFailure,
): string {
  return [organizationId, projectId, group.level, group.journey, group.code].join("\0");
}

function setBoundedEntry(
  state: Map<string, ApplicationFailureSuppressionEntry>,
  key: string,
  entry: ApplicationFailureSuppressionEntry,
  nowMs: number,
  maxEntries: number,
): void {
  state.delete(key);
  if (state.size >= maxEntries) pruneApplicationFailureState(nowMs, undefined, state);
  while (state.size >= maxEntries) {
    const oldest = state.keys().next().value;
    if (oldest === undefined) break;
    state.delete(oldest);
  }
  state.set(key, entry);
}

async function hydrateOrganizationState(
  organizationId: string,
  nowMs: number,
  state: Map<string, ApplicationFailureSuppressionEntry>,
  maxEntries: number,
  hydratedOrgs: Set<string>,
  loadRecent: (orgId: string, sinceMs: number) => Promise<readonly RecentApplicationFailureRecord[]>,
  inFlight: Map<string, Promise<void>>,
): Promise<void> {
  if (hydratedOrgs.has(organizationId)) return;
  const existing = inFlight.get(organizationId);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const records = await withTimeout(
        loadRecent(organizationId, nowMs - HYDRATION_LOOKBACK_MS),
        CALL_TIMEOUT_MS,
        "failure history load timed out",
      );
      const valid = records
        .filter(
          (record) =>
            Number.isFinite(record.notifiedAtMs) &&
            nowMs - record.notifiedAtMs < HYDRATION_LOOKBACK_MS,
        )
        .sort((a, b) => a.notifiedAtMs - b.notifiedAtMs);
      const hydrated = new Map<string, ApplicationFailureSuppressionEntry>();
      for (const record of valid) {
        const key = suppressionKey(organizationId, record.projectId, record);
        const prev = hydrated.get(key);
        const at = record.notifiedAtMs;
        // Keep the first timestamp of a fan-out burst, even for legacy deliveries.
        if (prev && at - prev.lastNotifiedAtMs <= FANOUT_DEDUPE_MS) continue;
        hydrated.set(key, {
          lastNotifiedAtMs: at,
          lastEventAtMs: at,
          streak: nextStreak(prev, at),
        });
      }
      // Merge into a combined map sorted by recency so older hydrated rows never evict fresher active keys.
      const combined = new Map<string, ApplicationFailureSuppressionEntry>();
      for (const [key, current] of state) {
        if (nowMs - current.lastEventAtMs < STREAK_RESET_MS) combined.set(key, current);
      }
      for (const [key, entry] of hydrated) {
        if (nowMs - entry.lastEventAtMs >= STREAK_RESET_MS) continue;
        combined.set(key, mergeSuppression(combined.get(key), entry));
      }
      const retained = [...combined.entries()]
        .sort((a, b) => a[1].lastEventAtMs - b[1].lastEventAtMs)
        .slice(-maxEntries);
      state.clear();
      for (const [key, entry] of retained) state.set(key, entry);
      hydratedOrgs.add(organizationId);
    } catch (err) {
      reportFailure(`failure history load failed for ${organizationId}`, err);
    } finally {
      inFlight.delete(organizationId);
    }
  })();
  inFlight.set(organizationId, promise);
  return promise;
}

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
          compareCodeUnits(a.journey, b.journey) ||
          compareCodeUnits(a.code, b.code),
    )
    .slice(0, Math.max(0, maxGroups));
}

export function pruneApplicationFailureState(
  nowMs: number,
  shouldRemoveProject?: (projectId: string) => boolean,
  state = SUPPRESSED,
): void {
  for (const [key, entry] of state) {
    if (nowMs - entry.lastEventAtMs >= STREAK_RESET_MS || shouldRemoveProject?.(key.split("\0")[1]!)) {
      state.delete(key);
    }
  }
}

export async function scanServerGroupApplicationFailures(opts: {
  runtime: Pick<RuntimeAdapter, "getRuntimeLogs">;
  targets: readonly ApplicationFailureProjectTarget[];
  nowMs?: number;
  remainingMs?: number;
  state?: Map<string, ApplicationFailureSuppressionEntry>;
  hydratedOrgs?: Set<string>;
  maxEntries?: number;
  maxContainers?: number;
  logTail?: number;
  isEnabled?: ReturnType<typeof applicationFailureCheck>;
  loadRecent?: (
    organizationId: string,
    sinceMs: number,
  ) => Promise<readonly RecentApplicationFailureRecord[]>;
  notify?: (failure: Parameters<typeof notifyApplicationFailure>[0]) => Promise<boolean | void>;
}): Promise<void> {
  const timeoutMs = Math.min(GROUP_DEADLINE_MS, opts.remainingMs ?? GROUP_DEADLINE_MS);
  if (timeoutMs <= 0) return;
  const nowMs = opts.nowMs ?? Date.now();
  const state = opts.state ?? SUPPRESSED;
  const hydratedOrgs =
    opts.hydratedOrgs ?? getOrCreateForState(HYDRATED_ORGS_BY_STATE, state, () => new Set());
  const inFlight = getOrCreateForState(HYDRATION_IN_FLIGHT_BY_STATE, state, () => new Map());
  const loadRecent =
    opts.loadRecent ?? (opts.state === undefined ? loadRecentApplicationFailureState : undefined);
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
      if (groups.length === 0) return;
      if (loadRecent) {
        await hydrateOrganizationState(
          target.organizationId,
          nowMs,
          state,
          maxEntries,
          hydratedOrgs,
          loadRecent,
          inFlight,
        );
      }
      if (abandoned) return;
      const due: Array<{ group: ApplicationFailureGroup; key: string; nextStreak: number }> = [];
      for (const group of groups) {
        const key = suppressionKey(target.organizationId, target.projectId, group);
        const prev = state.get(key);
        if (prev !== undefined && nowMs - prev.lastNotifiedAtMs < backoffMsForStreak(prev.streak)) {
          state.delete(key);
          state.set(key, {
            ...prev,
            lastEventAtMs: Math.max(prev.lastEventAtMs, group.latestEventAtMs),
          });
          continue;
        }
        due.push({ group, key, nextStreak: nextStreak(prev, nowMs) });
      }
      if (due.length === 0) return;
      const primary = due[0]!;
      const additional = due.slice(1).map((item) => item.group);
      try {
        const queued = await notify({
          organizationId: target.organizationId,
          projectId: target.projectId,
          deploymentId: target.deploymentId,
          projectName: target.projectName,
          scannedAtMs: nowMs,
          ...primary.group,
          ...(additional.length > 0 ? { additionalFailures: additional } : {}),
        });
        if (queued === false) return;
        // Write in reverse so due[0] (highest-severity failure) lands at the MRU tail.
        for (let i = due.length - 1; i >= 0; i--) {
          const item = due[i]!;
          setBoundedEntry(
            state,
            item.key,
            mergeSuppression(state.get(item.key), {
              lastNotifiedAtMs: nowMs,
              lastEventAtMs: item.group.latestEventAtMs,
              streak: item.nextStreak,
            }),
            nowMs,
            maxEntries,
          );
        }
      } catch (err) {
        reportFailure(`notification failed for ${target.projectSlug ?? target.projectId}`, err);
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
