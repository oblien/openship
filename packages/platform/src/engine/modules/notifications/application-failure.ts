import { repos } from "@repo/db";
import { canReceiveNotification } from "../../lib/notification-access";
import { resolveDashboardPublicUrl } from "../../lib/public-url";
import { projectSubscription } from "../../lib/notification-categories";
import { notification } from "../../lib/notification-dispatcher";

const category = "application.failure";

/** Deterministic code-unit string comparison independent of host locale. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface ApplicationFailureGroup {
  level: "warn" | "error";
  journey: string;
  code: string;
  count: number;
  latestEventAtMs: number;
}

interface Failure extends ApplicationFailureGroup {
  organizationId: string;
  projectId: string;
  projectName?: string;
  deploymentId: string;
  scannedAtMs: number;
  additionalFailures?: ApplicationFailureGroup[];
}

// One subscription and defaults lookup per server group, including when nobody opted in.
// Delivery always resolves fresh permissions and channel settings through the dispatcher.
export function applicationFailureCheck(projectIds: string[]) {
  const resolve = async (org: string) => {
    const [subscriptions, defaults] = await Promise.all([
      repos.notificationSubscription.listEnabledForDispatch(org, [
        category,
        ...projectIds.map((projectId) => projectSubscription(category, projectId)),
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
    for (const key of [category, projectSubscription(category, projectId)]) {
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

export function prepareApplicationFailure(input: Failure) {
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
  return notification.prepare({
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
}
