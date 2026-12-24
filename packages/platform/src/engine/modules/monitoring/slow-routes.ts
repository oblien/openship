/**
 * Alert when a production app keeps a visitor waiting.
 *
 * The edge already times every request, so this needs nothing from the app. The
 * `analytics:scrape` job passes in a day's slow routes per domain, as running totals:
 * the same slow request is seen again on every scrape of the day, and the reminder
 * timer is what keeps that to one alert.
 */

import { isRecord } from "@repo/contracts";
import { repos } from "@repo/db";
import { findActiveDeployment } from "../../lib/active-deployment";
import { resolveProjectTrafficSources } from "../../lib/project-analytics";
import { prepareSlowRoutes, type SlowRoute } from "../notifications/slow-route";
import {
  isProductionApplicationTarget,
  isSafeApplicationJourney,
  REMINDER_RETENTION_MS,
  sendDueAlerts,
  type AlertPolicy,
  type AlertTarget,
} from "./application-failures";

/** One day of slow requests, keyed by "METHOD /path", as the edge reports them. */
export interface EdgeSlowRoutes {
  project_id: string;
  routes: Record<string, { count: number; max_ms: number }>;
}

const ALERT_MS = 10_000;

const POLICY: AlertPolicy<SlowRoute & { latestEventAtMs: number }> = {
  backoffMs: [REMINDER_RETENTION_MS],
  resetMs: REMINDER_RETENTION_MS,
  // Two parts, so it can never equal a failure key, which has three.
  key: ({ route }) => `slow|${route}`,
  prepare: prepareSlowRoutes,
};

/** Validate the management response before exposing any visitor-controlled text. */
export function readSlowRoutes(report: EdgeSlowRoutes, minMs = 1_000): SlowRoute[] {
  if (!isRecord(report) || !isRecord(report.routes) || typeof report.project_id !== "string") return [];
  const rows: SlowRoute[] = [];
  for (const [route, sample] of Object.entries(report.routes).slice(0, 200)) {
    if (!isRecord(sample) || !isSafeApplicationJourney(route)) continue;
    if (!route.includes(" ") || route.includes("//") || route.includes("](")) continue;
    const { count, max_ms: maxMs } = sample;
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(maxMs) || maxMs < minMs) continue;
    rows.push({ route, count, maxMs });
  }
  return rows;
}

/** The edge groups www with the apex. Never guess when those hosts belong to different projects. */
export async function ownsSlowRoutes(domain: string, projectId: string): Promise<boolean> {
  const rows = await Promise.all([domain, `www.${domain}`].map(host => repos.domain.findByHostname(host)));
  return (
    rows.some(row => row?.verified && row.status !== "removing") &&
    rows.every(row => !row || row.projectId === projectId)
  );
}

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
async function findTarget(serverId: string, projectId: string): Promise<AlertTarget | null> {
  const project = await repos.project.findById(projectId);
  if (!project?.activeDeploymentId || project.disabledAt || !project.collectPaths || project.workspaceId) return null;
  const server = await repos.server.getInOrganization(serverId, project.organizationId);
  if (!server || server.workspaceId || server.purpose === "migration_source") return null;
  const deployment = await findActiveDeployment(project);
  if (!deployment || deployment.projectId !== projectId) return null;
  if (
    !isProductionApplicationTarget({
      environmentType: project.environmentType,
      deploymentEnvironment: deployment.environment,
    })
  )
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
  reports: Iterable<readonly [string, EdgeSlowRoutes]>,
  nowMs = Date.now(),
): Promise<void> {
  // Group both days before dispatch. Resolve project, deployment and server once
  // per project, and only when at least one route reached the alert threshold.
  const projects = new Map<string, Map<string, SlowRoute[]>>();
  for (const [domain, report] of reports) {
    const slow = readSlowRoutes(report, ALERT_MS);
    if (!slow.length) continue;
    const hosts = projects.get(report.project_id) ?? new Map<string, SlowRoute[]>();
    hosts.set(domain, [...(hosts.get(domain) ?? []), ...slow]);
    projects.set(report.project_id, hosts);
  }
  for (const [projectId, hosts] of projects) {
    const target = await findTarget(serverId, projectId);
    if (!target) continue;
    const routes = new Map<string, SlowRoute>();
    for (const source of await resolveProjectTrafficSources(projectId)) {
      if (source.kind !== "self-hosted" || source.serverId !== serverId) continue;
      const samples = hosts.get(source.domain);
      if (!samples || !(await ownsSlowRoutes(source.domain, projectId))) continue;
      for (const sample of samples) addSlowRoute(routes, sample);
    }
    if (!routes.size) continue;
    const groups = [...routes.values()]
      .sort((a, b) => b.maxMs - a.maxMs)
      .map((route) => ({ ...route, latestEventAtMs: nowMs }));
    await sendDueAlerts(target, groups, POLICY, nowMs);
  }
}
