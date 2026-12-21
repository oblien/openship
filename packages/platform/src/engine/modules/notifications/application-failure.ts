import { db, repos } from "@repo/db";
import { canReceiveNotification } from "../../lib/notification-access";
import { resolveDashboardPublicUrl } from "../../lib/public-url";
import { applicationFailureSubscription } from "../../lib/notification-categories";
import { notification } from "../../lib/notification-dispatcher";

const category = "application.failure";

interface Failure {
  organizationId: string;
  projectId: string;
  projectName?: string;
  deploymentId: string;
  level: "warn" | "error";
  journey: string;
  code: string;
  count: number;
  latestEventAtMs: number;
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

export async function notifyApplicationFailure(input: Failure): Promise<boolean> {
  const { organizationId, projectId, deploymentId, level, journey, code, count } = input;
  const save = await notification.prepare({
    organizationId,
    eventType: category,
    resourceType: "project",
    resourceId: projectId,
    idempotencyKey: JSON.stringify([
      category,
      projectId,
      deploymentId,
      level,
      journey,
      code,
      input.latestEventAtMs,
    ]),
    payload: {
      projectName: input.projectName,
      deploymentId,
      level,
      journey,
      code,
      count,
      url: resolveDashboardPublicUrl() + "/projects/" + projectId + "/health",
      message: `${journey} reported ${code} (${level}, ${count} in five minutes)`,
    },
  });
  if (!save.count) return false;
  await db.transaction(save);
  return true;
}
