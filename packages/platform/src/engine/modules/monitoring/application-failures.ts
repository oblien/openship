import { diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { safeErrorMessage, withTimeout, type LogEntry } from "@repo/core";
import type { RuntimeAdapter } from "@repo/adapters";
import { db, repos, createNotificationDeliveryRepo, type ApplicationFailureReminder } from "@repo/db";
import { createProvisionLock } from "../../lib/provision-lock";
import { mapWithLimit } from "@repo/platform/engine/lib/map-with-limit";
import {
  applicationFailureCheck,
  compareCodeUnits,
  prepareApplicationFailure,
  type ApplicationFailureGroup,
} from "@repo/platform/engine/modules/notifications/application-failure";

const WINDOW_MS = 5 * 60_000;
const BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000] as const;
const STREAK_RESET_MS = 8 * 60 * 60_000;
/** Longest quiet period any alert policy relies on. */
export const REMINDER_RETENTION_MS = 7 * 24 * 60 * 60_000;
const WARN_THRESHOLD = 3;
const MAX_FUTURE_SKEW_MS = 60_000;
const MAX_LINE_LENGTH = 512;
const LOG_TAIL = 500;
const CALL_TIMEOUT_MS = 5_000;
const GROUP_DEADLINE_MS = 20_000;
const CONCURRENCY = 4;
const MAX_CONTAINERS_PER_SERVER = 60;
const MAX_GROUPS_PER_PROJECT = 64;
const LOG_COMPONENT = "platform/engine/modules/monitoring/application-failures";

// Accepts Docker RFC3339Nano, ISO milliseconds, whole seconds, and explicit offsets.
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/;
const JOURNEY_RE =
  /^(?:[A-Z]{2,12} \/[/a-zA-Z0-9_.:{}\[\]$()-]{0,159}|[/a-zA-Z0-9_.:{}\[\]$()-]{1,160})$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,47}$/;

export type { ApplicationFailureGroup };
export type ParsedApplicationFailure = Pick<ApplicationFailureGroup, "level" | "journey" | "code">;
export type AlertTarget = {
  organizationId: string;
  projectId: string;
  projectName?: string;
  deploymentId: string;
};
export type ApplicationFailureProjectTarget = AlertTarget & {
  projectSlug?: string;
  environmentType?: string | null;
  deploymentEnvironment?: string | null;
  containerIds: string[];
};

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

/** Route labels can reach chat, webhooks and HTML mail. Only accept bounded plain labels. */
export function isSafeApplicationJourney(value: string): boolean {
  return !value.includes("://") && JOURNEY_RE.test(value);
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
  if (!isSafeApplicationJourney(row.journey) || !CODE_RE.test(row.code))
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
    const key = failureKey(parsed);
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
    );
}

export async function pruneApplicationFailureReminders(nowMs: number) {
  await repos.notificationDelivery.deleteExpiredFailureReminders(new Date(nowMs - REMINDER_RETENTION_MS));
}

// The parser excludes "|" in all three fields. The upgrade migration uses the same key.
function failureKey({ level, journey, code }: ParsedApplicationFailure): string {
  return [level, journey, code].join("|");
}

/** When a group repeats its alert, and what the alert says. */
export interface AlertPolicy<Group extends { latestEventAtMs: number }> {
  backoffMs: readonly number[];
  resetMs: number;
  key: (group: Group) => string;
  prepare: (
    target: AlertTarget,
    due: Group[],
    nowMs: number,
  ) => ReturnType<typeof prepareApplicationFailure>;
}

const FAILURE_POLICY: AlertPolicy<ApplicationFailureGroup> = {
  backoffMs: BACKOFF_MS,
  resetMs: STREAK_RESET_MS,
  key: failureKey,
  prepare: ({ organizationId, projectId, projectName, deploymentId }, [primary, ...additionalFailures], nowMs) =>
    prepareApplicationFailure({
      organizationId, projectId, projectName, deploymentId, scannedAtMs: nowMs,
      ...primary,
      ...(additionalFailures.length ? { additionalFailures } : {}),
    }),
};

/** Send one alert for every group that is due, and remember when each was last sent. */
export async function sendDueAlerts<Group extends { latestEventAtMs: number }>(
  target: AlertTarget,
  groups: Group[],
  policy: AlertPolicy<Group>,
  nowMs: number,
  abandoned: () => boolean = () => false,
): Promise<void> {
  const { organizationId, projectId } = target;
  // Resolve recipients outside the transaction, but serialize the entire decision
  // across workers so two scans cannot both claim the same reminder.
  const lock = createProvisionLock(`application-failure:${organizationId}:${projectId}`);
  await lock.run(async () => {
    if (abandoned()) return;
    const rows = await repos.notificationDelivery.listFailureReminders(
      organizationId, projectId, groups.map(policy.key), new Date(nowMs - policy.resetMs),
    );
    if (abandoned()) return;

    const previous = new Map(rows.map(row => [row.failureKey, row]));
    const updates = new Map<string, ApplicationFailureReminder>();
    const due: Group[] = [];
    for (const group of groups) {
      const key = policy.key(group);
      const prior = previous.get(key);
      if (prior) {
        if (group.latestEventAtMs > prior.lastEventAt.getTime()) {
          updates.set(key, { ...prior, lastEventAt: new Date(group.latestEventAtMs) });
        }
        const delay = policy.backoffMs[prior.streak - 1] ?? policy.backoffMs[policy.backoffMs.length - 1]!;
        if (nowMs - prior.lastNotifiedAt.getTime() < delay) continue;
      }
      // Limit the outbound batch only. Suppressed groups cannot crowd out a new failure.
      if (due.length < MAX_GROUPS_PER_PROJECT) due.push(group);
    }

    const save = due.length ? await policy.prepare(target, due, nowMs) : undefined;
    if (abandoned()) return;
    if (save?.count) {
      for (const group of due) {
        const key = policy.key(group);
        const prior = previous.get(key);
        updates.set(key, {
          organizationId, projectId, failureKey: key,
          lastNotifiedAt: new Date(nowMs),
          lastEventAt: new Date(Math.max(prior?.lastEventAt.getTime() ?? 0, group.latestEventAtMs)),
          streak: Math.min((prior?.streak ?? 0) + 1, policy.backoffMs.length),
        });
      }
    }
    if (!updates.size) return;
    await db.transaction(async tx => {
      if (save?.count) await save(tx);
      await createNotificationDeliveryRepo(tx).saveFailureReminders([...updates.values()]);
    });
  });
}

export async function scanServerGroupApplicationFailures(opts: {
  runtime: Pick<RuntimeAdapter, "getRuntimeLogs">;
  targets: readonly ApplicationFailureProjectTarget[];
  nowMs?: number;
  remainingMs?: number;
  maxContainers?: number;
  /** Owned by one server watch group and retired with that group's container index. */
  cursor?: { after?: string };
  logTail?: number;
  isEnabled?: ReturnType<typeof applicationFailureCheck>;
}): Promise<void> {
  const timeoutMs = Math.min(GROUP_DEADLINE_MS, opts.remainingMs ?? GROUP_DEADLINE_MS);
  if (timeoutMs <= 0) return;
  const nowMs = opts.nowMs ?? Date.now();
  const maxContainers = Math.max(0, opts.maxContainers ?? MAX_CONTAINERS_PER_SERVER);
  const logTail = Math.max(1, opts.logTail ?? LOG_TAIL);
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
    // Opt-in lookups finish out of order. Resume after a stable identity so
    // removing a container or changing the listing order cannot reset coverage.
    const queue = enabled.flatMap(target => {
      const batch = { target, entries: [] as LogEntry[], pending: 0 };
      return target.containerIds.map(containerId => ({
        batch, containerId, key: target.projectId + ":" + containerId,
      }));
    });
    const { cursor } = opts;
    if (queue.length === 0) {
      if (cursor) cursor.after = undefined;
      return;
    }
    if (cursor) queue.sort((a, b) => compareCodeUnits(a.key, b.key));
    const after = cursor?.after;
    const start = after ? Math.max(0, queue.findIndex(item => item.key > after)) : 0;
    const count = Math.min(queue.length, maxContainers);
    const reads = Array.from({ length: count }, (_, index) => queue[(start + index) % queue.length]!);
    for (const { batch } of reads) batch.pending++;

    await mapWithLimit(reads, CONCURRENCY, async ({ batch, containerId, key }) => {
      if (abandoned) return;
      // Advance on admission, including failed reads, never past unstarted work.
      if (cursor) cursor.after = key;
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
      try {
        await sendDueAlerts(target, groups, FAILURE_POLICY, nowMs, () => abandoned);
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
