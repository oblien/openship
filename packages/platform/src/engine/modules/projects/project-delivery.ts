import { hostingProvider } from "./hosting-provider";
import { managedReleaseUrls } from "../../lib/managed-release-urls";
import {
  AppError,
  isProviderManagedRelease,
  providerDelivery,
  isWildcardHostname,
  mapConcurrent,
  normalizeServedHostname,
  safeErrorMessage,
  matchingManagedDestination,
} from "@repo/core";
import { repos, type Project, type Deployment } from "@repo/db";
import type { DeliveryTopology } from "@repo/contracts";
import { assertResourceInOrg } from "../../lib/resource-access";
import { activeDeploymentForProject, findActiveDeployment } from "../../lib/active-deployment";
import { resolveServerHost } from "../../lib/server-target";
import { resolveCloudAccount } from "../credentials/cloud-account";
import { hostingDns } from "../dns/hosting-domain-dns";
import { resolveDnsManager } from "../dns/dns-credential.service";

export async function activeDelivery(project: Project, deployment?: Deployment) {
  const meta = deployment?.meta as
    import("../deployments/build.service").DeploymentConfigSnapshot | null;
  const dest = matchingManagedDestination(project, meta);
  const receipt = dest && meta && hostingProvider(dest).compose?.receipt(meta);
  const providerUrl = receipt?.private ? "" : managedReleaseUrls(deployment)?.providerUrl;
  if (!activeDeploymentForProject(project, deployment) || !dest || providerUrl === undefined)
    throw new AppError(
      "The active release does not match this hosting destination.",
      409,
      "HOSTING_RELEASE_MISMATCH",
    );
  const { capabilities } = await resolveCloudAccount(
    project.organizationId,
    dest.credentialId,
    dest.region,
    "compute",
    dest.provider === "cloudflare" ? dest.linkedWorker : undefined,
  );
  if (capabilities.provider !== dest.provider)
    throw new AppError(
      "This account cannot manage the active release.",
      409,
      "HOSTING_DELIVERY_UNAVAILABLE",
    );
  const release = { project: project.id, url: providerUrl };
  if (dest.kind === "compose") {
    if (!("composeDelivery" in capabilities)) throw new AppError("Managed container delivery is unavailable.", 409, "HOSTING_DELIVERY_UNAVAILABLE");
    const adapter = capabilities.composeDelivery;
    if (!receipt?.resource || !receipt.revision)
      throw new AppError(
        "The active container release is missing its deployment receipt.",
        409,
        "HOSTING_RELEASE_MISMATCH",
      );
    const stack = {
      ...release,
      kind: dest.kind,
      resource: receipt.resource,
      revision: receipt.revision,
    };
    return {
      provider: dest.provider,
      updateRoutes: (input: Parameters<typeof adapter.updateRoutes>[1]) => adapter.updateRoutes(stack, input),
      inspect: () => adapter.inspect(stack),
      setEnabled: (on: boolean) => adapter.setEnabled(stack, on),
    };
  }
  const adapter = capabilities.delivery;
  if (!adapter) throw new AppError("Site delivery is unavailable.", 409, "HOSTING_DELIVERY_UNAVAILABLE");
  const site = { ...release, kind: dest.kind };
  return {
    provider: dest.provider,
    inspect: () => adapter.inspect(site),
    setEnabled: (on: boolean) => adapter.setEnabled(site, on),
  };
}

export async function changeProjectDelivery(
  project: Project,
  deployment: Deployment | undefined,
  enabled: boolean,
) {
  const { setEnabled } = await activeDelivery(project, deployment);
  const kind = enabled ? "resume" : "pause";
  await repos.project.update(project.id, { lifecycleOperation: { kind, status: "running" } });
  try {
    const { pending } = await setEnabled(enabled);
    await repos.project.update(project.id, {
      disabledAt: enabled ? null : (project.disabledAt ?? new Date()),
      lifecycleOperation: null,
    });
    return {
      success: true,
      message: pending
        ? "The hosting provider accepted the change. Public access is updating."
        : enabled
          ? "Project enabled"
          : "Project disabled",
    };
  } catch (error) {
    const message = safeErrorMessage(error);
    await repos.project.update(project.id, {
      lifecycleOperation: { kind, status: "failed", error: message },
    });
    if (error instanceof AppError) throw error;
    throw new AppError(message, 502, "HOSTING_DELIVERY_FAILED");
  }
}

/** DNS ownership and public traffic are independent. Only an actual proxy record or applied tunnel is an edge. */
async function addProxyRoutes(
  graph: DeliveryTopology,
  hosts: string[],
  target: string,
  check: (host: string) => Promise<boolean>,
) {
  const names = [...new Set(hosts)].filter((host) => !isWildcardHostname(host));
  const observations = await mapConcurrent(names, 4, async (host) => {
    try {
      return await check(host);
    } catch {
      // diagnostics-ignore: An inconclusive proxy check is unknown, never proof that DNS is direct.
      return null;
    }
  });
  const proxied = names.filter((host, i) => {
    if (observations[i] === null)
      graph.warnings.push("Could not verify the ingress for " + host + ".");
    return observations[i] === true;
  });
  if (!proxied.length) return;
  graph.nodes.unshift({
    id: "proxy",
    name: "Cloudflare Edge",
    description: proxied.join(", "),
    column: 0,
    service: "cloudflare",
    state: "configured",
  });
  graph.routes.push({ source: "proxy", target, label: proxied.join(", ") });
}

export async function projectDeliveryTopology(org: string, id: string): Promise<DeliveryTopology> {
  const project = await repos.project.findById(id);
  assertResourceInOrg(project, "Project", org, id);
  if (project.providerImport) return providerDelivery(project.providerImport);
  const active = await findActiveDeployment(project);
  const graph: DeliveryTopology = { nodes: [], routes: [], warnings: [] };
  if (!active) return graph;
  if (isProviderManagedRelease(project) || isProviderManagedRelease(active.meta ?? {})) {
    const { inspect, provider } = await activeDelivery(project, active);
    const info = await inspect();
    if (provider === "cloudflare") return info.topology;
    await addProxyRoutes(
      info.topology,
      info.aliases,
      "distribution",
      async (host) => (await hostingDns(org, id, info, host, false, false)).proxy === "cloudflare",
    );
    return info.topology;
  }
  const domains = await repos.domain.listByProject(id);
  if (!domains.length) return graph;
  const byName = new Map(domains.map((d) => [d.hostname, d]));
  const serverId = (active.meta as { serverId?: string } | null)?.serverId ?? project.serverId;
  const server = await resolveServerHost(org, serverId ?? undefined);
  await addProxyRoutes(graph, [...byName.keys()], "server-edge", async (host) => {
    const binding = await repos.ingress.forDomain(byName.get(host)!.id);
    if (binding?.status === "ready" && binding.hostname === host) {
      const tunnel = await repos.ingress.get(org, binding.connectionId);
      if (tunnel?.status === "ready" && tunnel.tunnelId) return true;
    }
    if (!server) return false;
    const lookup = await resolveDnsManager(org, host);
    if (lookup.status === "unavailable" || lookup.status === "unauthorized")
      throw new Error(lookup.reason);
    if (lookup.status !== "matched" || lookup.manager.provider.descriptor.name !== "cloudflare")
      return false;
    const { provider, credentials, zone } = lookup.manager;
    const records = await provider.listRecords(credentials, zone.id, { name: host });
    return records.some(
      (r) =>
        r.proxied &&
        normalizeServedHostname(r.name) === host &&
        ["A", "AAAA", "CNAME"].includes(r.type) &&
        normalizeServedHostname(r.content) === normalizeServedHostname(server),
    );
  });
  return graph;
}
