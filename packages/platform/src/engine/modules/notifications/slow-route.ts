import { resolveDashboardPublicUrl } from "../../lib/public-url";
import { notification } from "../../lib/notification-dispatcher";
import type { AlertTarget } from "../monitoring/application-failures";

const category = "application.slow";

export interface SlowRoute {
  /** "METHOD /path", with ids collapsed by the edge. */
  route: string;
  /** Requests that day that waited one second or longer. */
  count: number;
  maxMs: number;
}

const seconds = ({ maxMs }: SlowRoute) => `${(maxMs / 1000).toFixed(1)} s`;

export function prepareSlowRoutes(
  { organizationId, projectId, projectName, deploymentId }: AlertTarget,
  due: SlowRoute[],
  nowMs: number,
) {
  const [slowest, ...others] = due.map(({ route, count, maxMs }) => ({ route, count, maxMs }));
  const day = new Date(nowMs).toISOString().slice(0, 10);
  return notification.prepare({
    organizationId,
    eventType: category,
    resourceType: "project",
    resourceId: projectId,
    idempotencyKey: JSON.stringify([category, projectId, day, ...due.map(({ route }) => route).sort()]),
    payload: {
      projectName,
      deploymentId,
      scannedAtMs: nowMs,
      ...slowest,
      ...(others.length ? { additionalRoutes: others } : {}),
      url: `${resolveDashboardPublicUrl()}/projects/${projectId}/health`,
      message:
        `${slowest.route} took ${seconds(slowest)} to start answering` +
        (others.length
          ? ` (+${others.length} more: ${others
              .slice(0, 3)
              .map((other) => `${other.route} ${seconds(other)}`)
              .join(", ")}${others.length > 3 ? ", ..." : ""})`
          : ""),
    },
  });
}
