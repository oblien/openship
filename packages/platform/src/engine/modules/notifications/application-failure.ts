import { db, repos } from "@repo/db";
import { canReceiveNotification } from "../../lib/notification-access";
import { resolveDashboardPublicUrl } from "../../lib/public-url";
import { applicationFailureSubscription } from "../../lib/notification-categories";
import { notification } from "../../lib/notification-dispatcher";

const category = "application.failure";

/** Deterministic code-unit string comparison independent of host locale. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface ApplicationFailureSummary {
  level: "warn" | "error";
  journey: string;
  code: string;
  count: number;
  latestEventAtMs: number;
}

export interface RecentApplicationFailureRecord {
  projectId: string;
  level: "warn" | "error";
  journey: string;
  code: string;
  notifiedAtMs: number;
}

interface Failure extends ApplicationFailureSummary {
  organizationId: string;
  projectId: string;
  projectName?: string;
  deploymentId: string;
  scannedAtMs: number;
  additionalFailures?: ApplicationFailureSummary[];
}

// One subscription and defaults lookup per server group, including when nobody opted in.
// Delivery always resolves fresh permissions and channel settings through the dispatcher.
export function applicationFailureCheck(projectIds: string[]) {
  const resolve = async (org: string) => {
    const [subscriptions, defaults] = await Promise.all([
      repos.notificationSubscription.listEnabledForDispatch(org, [
        category,
        ...projectIds.map(applicationFailureSubscription),
      ]),
      repos.notificationDefault.listByOrganization(org),
    ]);
    const users = new Map<string, Set<string>>();
    for (const sub of subscriptions) {
      const recipients = users.get(sub.category) ?? new Set<string>();
      recipients.add(sub.userId);
      users.set(sub.category, recipients);
    }
    return {
      users,
      byDefault: defaults.some((row) => row.category === category && row.defaultEnabled),
    };
  };
  const lookups = new Map<string, ReturnType<typeof resolve>>();
  return async (organizationId: string, projectId: string): Promise<boolean> => {
    const lookup = lookups.get(organizationId) ?? resolve(organizationId);
    lookups.set(organizationId, lookup);
    const { users, byDefault } = await lookup;
    if (byDefault) return true;
    for (const key of [category, applicationFailureSubscription(projectId)]) {
      for (const userId of users.get(key) ?? []) {
        if (
          await canReceiveNotification(userId, organizationId, {
            category,
            payload: { resourceType: "project", resourceId: projectId },
          })
        )
          return true;
      }
    }
    return false;
  };
}

function parseFailureEntry(
  row: unknown,
): { level: "warn" | "error"; journey: string; code: string } | null {
  if (!row || typeof row !== "object") return null;
  const item = row as Record<string, unknown>;
  if (
    (item.level !== "warn" && item.level !== "error") ||
    typeof item.journey !== "string" ||
    typeof item.code !== "string"
  )
    return null;
  return { level: item.level, journey: item.journey, code: item.code };
}

export async function loadRecentApplicationFailureState(
  organizationId: string,
  sinceMs: number,
): Promise<RecentApplicationFailureRecord[]> {
  const rows = await repos.notificationDelivery.listRecentApplicationFailureDeliveries(
    organizationId,
    new Date(sinceMs),
  );
  const records: RecentApplicationFailureRecord[] = [];
  for (const row of rows) {
    const createdAtMs = row.createdAt instanceof Date ? row.createdAt.getTime() : NaN;
    if (!Number.isFinite(createdAtMs) || !row.payload || typeof row.payload !== "object") continue;
    const payload = row.payload as Record<string, unknown>;
    // Use the same scan clock as the live monitor. Older deliveries only have the
    // database insert time, which can lag the scan by several seconds.
    const { scannedAtMs } = payload;
    const notifiedAtMs =
      typeof scannedAtMs === "number" && Number.isSafeInteger(scannedAtMs) &&
      scannedAtMs >= sinceMs && scannedAtMs <= createdAtMs
        ? scannedAtMs
        : createdAtMs;
    const projectId = typeof payload.resourceId === "string" ? payload.resourceId : null;
    if (!projectId) continue;
    const primary = parseFailureEntry(payload);
    if (primary) records.push({ projectId, ...primary, notifiedAtMs });
    if (Array.isArray(payload.additionalFailures)) {
      for (const extra of payload.additionalFailures) {
        const parsed = parseFailureEntry(extra);
        if (parsed) records.push({ projectId, ...parsed, notifiedAtMs });
      }
    }
  }
  return records;
}

export async function notifyApplicationFailure(input: Failure): Promise<boolean> {
  const { organizationId, projectId, deploymentId, level, journey, code, count } = input;
  const extras = input.additionalFailures?.length ? input.additionalFailures : undefined;
  const extraSuffix = extras
    ? ` (+${extras.length} more in same scan: ${extras
        .slice(0, 3)
        .map((item) => `${item.journey} ${item.code} (${item.count})`)
        .join(", ")}${extras.length > 3 ? ", ..." : ""})`
    : "";
  const canonicalFailures = [input, ...(extras ?? [])]
    .map((item) => [item.level, item.journey, item.code, item.latestEventAtMs] as const)
    .sort(
      (a, b) =>
        compareCodeUnits(a[0], b[0]) ||
        compareCodeUnits(a[1], b[1]) ||
        compareCodeUnits(a[2], b[2]) ||
        a[3] - b[3],
    );
  const save = await notification.prepare({
    organizationId,
    eventType: category,
    resourceType: "project",
    resourceId: projectId,
    idempotencyKey: JSON.stringify([category, projectId, ...canonicalFailures]),
    payload: {
      projectName: input.projectName,
      deploymentId,
      scannedAtMs: input.scannedAtMs,
      level,
      journey,
      code,
      count,
      ...(extras
        ? {
            additionalFailures: extras.map((item) => ({
              level: item.level,
              journey: item.journey,
              code: item.code,
              count: item.count,
            })),
          }
        : {}),
      url: resolveDashboardPublicUrl() + "/projects/" + projectId + "/health",
      message: `${journey} reported ${code} (${level}, ${count} in five minutes)${extraSuffix}`,
    },
  });
  if (!save.count) return false;
  await db.transaction(save);
  return true;
}
