/**
 * Alert when a production app keeps a visitor waiting.
 *
 * The edge already times every request, so this needs nothing from the app. The
 * `analytics:scrape` job passes in a day's slow routes per domain, as running totals:
 * the same slow request is seen again on every scrape of the day, and the reminder
 * timer is what keeps that to one alert.
 */

import { repos } from "@repo/db";
import { findActiveDeployment } from "../../lib/active-deployment";
import { resolveProjectTrafficSources } from "../../lib/project-analytics";
import { prepareSlowRoutes, type SlowRoute } from "../notifications/slow-route";
import {
  isProductionApplicationTarget,
  REMINDER_RETENTION_MS,
  sendDueAlerts,
  type AlertPolicy,
  type AlertTarget,
} from "./application-failures";

/** One day of slow requests, keyed by "METHOD /path", as the edge reports them. */
export type EdgeSlowRoutes = Record<string, { count: number; max_ms: number }>;

const ALERT_MS = 10_000;

const POLICY: AlertPolicy<SlowRoute & { latestEventAtMs: number }> = {
  backoffMs: [REMINDER_RETENTION_MS],
  resetMs: REMINDER_RETENTION_MS,
  // Two parts, so it can never equal a failure key, which has three.
  key: ({ route }) => `slow|${route}`,
  prepare: prepareSlowRoutes,
};

/** Merge one route into a set that spans several hostnames. */
export function addSlowRoute(into: Map<string, SlowRoute>, { route, count, maxMs }: SlowRoute) {
  const prior = into.get(route);
  into.set(route, {
    route,
    count: count + (prior?.count ?? 0),
    maxMs: Math.max(maxMs, prior?.maxMs ?? 0),
  });
}

/** The production project that answers for a hostname on this server. */
async function findTarget(serverId: string, domain: string): Promise<AlertTarget | null> {
  // The edge counts www.example.com under example.com.
  const row =
    (await repos.domain.findByHostname(domain)) ??
    (await repos.domain.findByHostname(`www.${domain}`));
  const project = row && (await repos.project.findById(row.projectId));
  const deployment = project && (await findActiveDeployment(project));
  if (!deployment || project.disabledAt) return null;
  if (
    !isProductionApplicationTarget({
      environmentType: project.environmentType,
      deploymentEnvironment: deployment.environment,
    })
  )
    return null;
  const sources = await resolveProjectTrafficSources(project.id);
  if (!sources.some((s) => s.kind === "self-hosted" && s.serverId === serverId && s.domain === domain))
    return null;
  return {
    organizationId: project.organizationId,
    projectId: project.id,
    projectName: project.name,
    deploymentId: deployment.id,
  };
}

export async function alertSlowRoutes(
  serverId: string,
  byDomain: ReadonlyMap<string, EdgeSlowRoutes>,
  nowMs = Date.now(),
): Promise<void> {
  const projects = new Map<string, { target: AlertTarget; routes: Map<string, SlowRoute> }>();
  for (const [domain, slowRoutes] of byDomain) {
    const slow = Object.entries(slowRoutes).filter(([, { max_ms }]) => max_ms >= ALERT_MS);
    if (slow.length === 0) continue;
    const target = await findTarget(serverId, domain);
    if (!target) continue;
    const slot = projects.get(target.projectId) ?? { target, routes: new Map() };
    projects.set(target.projectId, slot);
    for (const [name, { count, max_ms }] of slow) {
      // A visitor chooses the path, and it ends up in chat and email: no markup, no links.
      const route = name.replace(/[^\w/.:{}$ -]|:(?=\/)/g, "_");
      addSlowRoute(slot.routes, { route, count, maxMs: max_ms });
    }
  }
  for (const { target, routes } of projects.values()) {
    const groups = [...routes.values()]
      .sort((a, b) => b.maxMs - a.maxMs)
      .map((route) => ({ ...route, latestEventAtMs: nowMs }));
    await sendDueAlerts(target, groups, POLICY, nowMs);
  }
}
