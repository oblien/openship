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
import { resolveProjectTraffic } from "../../lib/project-analytics";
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

/** www and the apex share a counter. Check every reported pair together and
 * discard a pair if either hostname belongs to a different project. */
export async function ownedSlowRoutes(
  projectId: string,
  hosts: ReadonlyMap<string, SlowRoute[]>,
): Promise<SlowRoute[]> {
  if (!hosts.size) return [];
  const hostnames = [...hosts.keys()].flatMap(domain => [domain, `www.${domain}`]);
  const owners = await repos.domain.listHostnameOwners(hostnames);
  const byHost = new Map(owners.map(row => [row.hostname, row]));
  const routes = new Map<string, SlowRoute>();
  for (const [domain, samples] of hosts) {
    const pair = [byHost.get(domain), byHost.get(`www.${domain}`)];
    if (pair.some(row => row && row.projectId !== projectId)) continue;
    if (!pair.some(row => row?.verified && row.status !== "removing")) continue;
    for (const { route, count, maxMs } of samples) {
      const prior = routes.get(route);
      routes.set(route, {
        route,
        count: count + (prior?.count ?? 0),
        maxMs: Math.max(maxMs, prior?.maxMs ?? 0),
      });
    }
  }
  return [...routes.values()].sort((a, b) => b.maxMs - a.maxMs);
}

/** The production project that answers for a hostname on this server. */
async function findTarget(serverId: string, projectId: string) {
  const project = await repos.project.findById(projectId);
  if (!project?.activeDeploymentId || project.disabledAt || !project.collectPaths || project.workspaceId) return null;
  const server = await repos.server.getInOrganization(serverId, project.organizationId);
  if (!server || server.workspaceId || server.purpose === "migration_source") return null;
  const { deployment, sources } = await resolveProjectTraffic(project);
  if (!deployment) return null;
  if (
    !isProductionApplicationTarget({
      environmentType: project.environmentType,
      deploymentEnvironment: deployment.environment,
    })
  )
    return null;
  const target: AlertTarget = {
    organizationId: project.organizationId,
    projectId: project.id,
    projectName: project.name,
    deploymentId: deployment.id,
  };
  const domains = sources
    .filter(source => source.kind === "self-hosted" && source.serverId === serverId)
    .map(source => source.domain);
  return { target, domains };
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
    const match = await findTarget(serverId, projectId);
    if (!match) continue;
    const tracked = new Map<string, SlowRoute[]>();
    for (const domain of match.domains) {
      const samples = hosts.get(domain);
      if (samples) tracked.set(domain, samples);
    }
    const routes = await ownedSlowRoutes(projectId, tracked);
    if (!routes.length) continue;
    const groups = routes.map(route => ({ ...route, latestEventAtMs: nowMs }));
    await sendDueAlerts(match.target, groups, POLICY, nowMs);
  }
}
