/** Resolve the domains and servers that own a project's request traffic. */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { findActiveDeployment } from "@repo/platform/engine/lib/active-deployment";
import { projectTrafficCapabilities, normalizeTrackedDomain, type AwsReleaseDestination, type DeployTarget, type CloudflareReleaseDestination, isHostedTarget, managedReleaseTarget } from "@repo/core";
import { repos, type Project } from "@repo/db";
import { managedReleaseUrls } from "./managed-release-urls";
import { isOblienBackedDeployment } from "./platform-mode";

// ─── Domain normalisation ────────────────────────────────────────────────────

/**
 * Normalize a hostname to match OpenResty's tracking key format.
 * Lua `site_logger.lua` stores counters under lowercase, no-www keys.
 */
export { normalizeTrackedDomain } from "@repo/core";

// ─── Project → domain + server resolution ────────────────────────────────────

export interface ProjectTracking {
  domain: string;
  serverId: string;
}

export type ProjectTrafficSource =
  | { kind: "worker"; domain: string; alias?: string; deployTarget: "cloudflare"; destination: CloudflareReleaseDestination }
  | { kind: "cloudfront"; domain: string; alias?: string; deployTarget: "aws"; destination: AwsReleaseDestination }
  | {
      kind: "self-hosted";
      domain: string;
      serverId: string;
      deployTarget: string | null;
    }
  | {
      kind: "cloud";
      domain: string;
      deployTarget: "cloud";
    };

async function resolveTrafficRuntime(project: Project) {
  let deployTarget: string | null = null;
  let serverId: string | null = project.serverId;
  let hosted: Extract<ProjectTrafficSource, { kind: "cloudfront" | "worker" }> | undefined;

  const dep = await findActiveDeployment(project);
  if (dep) {
    const meta = dep.meta as { deployTarget?: DeployTarget; serverId?: string; awsRelease?: AwsReleaseDestination; cloudflareRelease?: CloudflareReleaseDestination } | null;
    deployTarget = meta?.deployTarget ?? null;
    if (meta?.serverId) serverId = meta.serverId;
    const urls = managedReleaseUrls(dep);
    const providerUrl = urls?.providerUrl;
    const alias = urls && urls.primaryUrl !== providerUrl ? new URL(urls.primaryUrl).hostname : undefined;
    if (deployTarget === "cloudflare" && meta?.cloudflareRelease && providerUrl && URL.canParse(providerUrl)) {
      hosted = { kind: "worker", domain: new URL(providerUrl).hostname, alias, deployTarget, destination: meta.cloudflareRelease };
    }
    if (meta?.awsRelease && providerUrl && projectTrafficCapabilities({ deployTarget: meta.deployTarget, providerUrl }).scope === "distribution") {
      hosted = { kind: "cloudfront", ...(alias && { alias }), domain: new URL(providerUrl).hostname, deployTarget: "aws", destination: meta.awsRelease };
    }
  }

  return { deployment: dep, deployTarget: deployTarget ?? managedReleaseTarget(project) ?? (project.workspaceId ? "cloud" : serverId ? "server" : null), serverId, hosted };
}

async function resolveProjectTrackedDomains(project: Project): Promise<string[]> {
  const rows = await repos.domain.listByProject(project.id);
  const hostnames = rows
    .map((domain) => domain.hostname)
    .filter((hostname): hostname is string => Boolean(hostname?.trim()))
    .map(normalizeTrackedDomain);

  return Array.from(new Set(hostnames));
}

/**
 * Resolve the tracked domain and server for a project.
 *
 * Domain resolution order:
 *   1. Primary domain from DB (`domain` table)
 *   2. Slug-based managed subdomain (`project.slug.baseDomain`)
 *
 * Server resolution order:
 *   1. Active deployment's `meta.serverId`
 *   2. This box's own canonical (`isLocal`) row, scoped to the project's organization
 *
 * There is no third step: a project whose org has neither is not observable from here.
 */
export async function resolveProjectTracking(projectId: string): Promise<ProjectTracking | null> {
  const source = await resolveProjectTrafficSource(projectId);
  if (!source || source.kind !== "self-hosted") {
    return null;
  }

  return { domain: source.domain, serverId: source.serverId };
}

/**
 * Map a fixed list of tracked domains to their traffic sources — the shared core
 * of the single/plural resolvers below. SaaS/OpenShip Cloud deploys observe
 * traffic at the Oblien edge; self-hosted deploys observe it via the target
 * server's OpenResty management API. Empty domain list (or no resolvable server)
 * → no sources.
 */
async function buildTrafficSourcesForDomains(
  project: Project,
  domains: string[],
  runtime: Awaited<ReturnType<typeof resolveTrafficRuntime>>,
): Promise<ProjectTrafficSource[]> {
  if (domains.length === 0) return [];

  let { deployTarget, serverId } = runtime;

  if (isOblienBackedDeployment(deployTarget)) {
    return domains.map((domain) => ({
      kind: "cloud" as const,
      domain,
      deployTarget: "cloud" as const,
    }));
  }

  // Server: the deployment's own meta, else THIS box's canonical row — the same rule
  // `postEdgeMgmt` uses in edge-management.ts, so read and write resolve one machine.
  //
  // NOT `server.list()[0]`: that query is unscoped by organization AND by `isLocal`
  // (server.repo.ts), so it returns the oldest row in the whole instance. On a box
  // whose oldest row is a remote or foreign-org server — desktop, host-control-off,
  // or an install that added remotes before its own row existed — a derived-local
  // project (no `meta.serverId`, which is every one of them: deployment-runtime
  // records the id only for the "server" target) had its traffic read from, and its
  // tracked hostnames written to, a machine it never deployed to. `sshManager.acquire`
  // looks the id up with no organizationId, and the caller holds only `{project, read}`.
  //
  // No local row means this box is not a deploy target, so there is no edge of ours to
  // read and returning nothing is the correct answer, not a guess at another host.
  if (!serverId) {
    const local = await repos.server.findLocal(project.organizationId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/project-analytics"); return undefined; });
    serverId = local?.id ?? null;
  }
  if (!serverId) return [];

  return domains.map((domain) => ({
    kind: "self-hosted" as const,
    domain,
    serverId,
    deployTarget,
  }));
}

/** Resolve the release and its traffic sources from the same active deployment.
 * Single-domain views must validate the requested hostname against this project.
 * A missing or unknown selection falls back to the primary domain. */
export async function resolveProjectTraffic(
  project: Project,
  opts?: { domain?: string; primaryOnly?: boolean },
) {
  const runtime = await resolveTrafficRuntime(project);
  const { deployment, hosted, deployTarget } = runtime;
  if (isHostedTarget(deployTarget)) return { deployment, sources: hosted ? [hosted] : [] };

  let domains: string[];
  if (opts?.domain || opts?.primaryOnly) {
    const requested = opts.domain?.trim();
    const normalized = requested && normalizeTrackedDomain(requested);
    if (normalized && (await resolveProjectTrackedDomains(project)).includes(normalized)) {
      domains = [normalized];
    } else {
      const primary = await repos.domain.getPrimaryByProject(project.id);
      domains = primary?.hostname ? [normalizeTrackedDomain(primary.hostname)] : [];
    }
  } else {
    domains = await resolveProjectTrackedDomains(project);
  }
  return { deployment, sources: await buildTrafficSourcesForDomains(project, domains, runtime) };
}

/** One validated route, or the primary tracked route. */
export async function resolveProjectTrafficSource(
  projectId: string,
  opts?: { domain?: string },
): Promise<ProjectTrafficSource | null> {
  const project = await repos.project.findById(projectId);
  if (!project) return null;
  const { sources } = await resolveProjectTraffic(project, { domain: opts?.domain, primaryOnly: true });
  return sources[0] ?? null;
}

/** Aggregate every tracked domain unless a single route is requested. */
export async function resolveProjectTrafficSources(
  projectId: string,
  opts?: { domain?: string },
): Promise<ProjectTrafficSource[]> {
  const project = await repos.project.findById(projectId);
  if (!project) return [];
  return (await resolveProjectTraffic(project, opts)).sources;
}
