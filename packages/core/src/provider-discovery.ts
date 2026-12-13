import { isProviderProjectKind, type ProviderResource, type ResourceRef } from "./provider-import";

export const maxRelatedResources = 48;
// Public gateways are entry points too, but their upstream routing chain can
// still be followed from a workload. Higher ranks identify the workloads.
export const gatewayPriority = 1;
export interface DiscoveryResource extends ProviderResource, ResourceRef {
  service?: string;
  projectId?: string;
  // Only exact, unambiguous references produce links. Tokens are scoped digests,
  // never raw configuration, origin URLs, secrets or environment values.
  addresses: string[];
  targets: {
    address: string;
    label: string;
    inferred?: boolean;
    reverse?: boolean;
    supporting?: boolean;
  }[];
  group?: { id: string; name: string; by: "stack" | "tag" };
  monthlyUsd?: number;
  priority: number;
}
export interface DiscoveryIssue {
  source: string;
  reason: "denied" | "unavailable" | "limit" | "timeout";
}
export interface DiscoveryPage {
  resources: DiscoveryResource[];
  issues: DiscoveryIssue[];
}
export interface DiscoveryPlan {
  scopes: string[];
  issues: DiscoveryIssue[];
}
export interface DiscoveryEdge {
  source: string;
  target: string;
  label: string;
  inferred?: boolean;
}
export type ApplicationSuggestion = {
  id: string;
  name: string;
  by: "stack" | "tag" | "resource";
  primary: DiscoveryResource;
  members: DiscoveryResource[];
  edges: DiscoveryEdge[];
};

export const resourceRefKey = ({ kind, region, id }: ResourceRef) =>
  JSON.stringify([kind, region, id]);
export const discoveryKey = (item: DiscoveryResource) =>
  JSON.stringify([item.kind, item.region, item.id, item.service]);

/** Resolve addresses across the entire account before filtering to a project.
 * A collision must stay ambiguous even when one of its endpoints is deselected. */
export function discoveryGraph(pages: DiscoveryPage[]) {
  const nodes = new Map<string, DiscoveryResource>();
  const addresses = new Map<string, string | null>();
  for (const page of pages)
    for (const item of page.resources) {
      const key = discoveryKey(item);
      nodes.set(key, item);
      for (const address of item.addresses) {
        const other = addresses.get(address);
        addresses.set(address, other === undefined || other === key ? key : null);
      }
    }
  const adjacent = new Map<string, DiscoveryEdge[]>();
  const upstream = new Map<string, DiscoveryEdge[]>();
  const edges = new Map<string, DiscoveryEdge>();
  for (const [key, node] of nodes)
    for (const ref of node.targets) {
      const dest = addresses.get(ref.address);
      if (!dest || dest === key) continue;
      const [source, target] = ref.reverse ? [dest, key] : [key, dest];
      const id = JSON.stringify([source, target, ref.label]);
      if (edges.has(id)) continue;
      const edge = { source, target, label: ref.label, inferred: ref.inferred };
      edges.set(id, edge);
      // Only follow incoming routes or explicitly supporting resources
      // (e.g. certificates) when visiting a shared public gateway.
      for (const endpoint of ref.supporting ? [source, target] : [target]) {
        const list = upstream.get(endpoint) ?? [];
        list.push(edge);
        upstream.set(endpoint, list);
      }
      for (const endpoint of [source, target]) {
        const list = adjacent.get(endpoint) ?? [];
        list.push(edge);
        adjacent.set(endpoint, list);
      }
    }
  return { nodes, adjacent, upstream };
}

export type DiscoveryGraph = ReturnType<typeof discoveryGraph>;

/** Combine independent pages in any arrival order. A shared queue, zone, ingress
 * or database is context for multiple apps, never evidence of common ownership. */
export function suggestApplications(
  input: DiscoveryPage[] | DiscoveryGraph,
): ApplicationSuggestion[] {
  const { nodes, adjacent, upstream } = Array.isArray(input) ? discoveryGraph(input) : input;
  const routed = new Set<string>();
  for (const [key, links] of upstream)
    if (
      links.some(
        (e) =>
          e.target === key &&
          !e.inferred &&
          (nodes.get(e.source)?.priority ?? 0) <= gatewayPriority,
      )
    )
      routed.add(key);
  const order = (a: DiscoveryResource, b: DiscoveryResource) =>
    b.priority - a.priority ||
    Number(routed.has(discoveryKey(b))) - Number(routed.has(discoveryKey(a))) ||
    a.name.localeCompare(b.name) ||
    discoveryKey(a).localeCompare(discoveryKey(b));
  const groups = new Map<string, DiscoveryResource[]>();
  for (const [key, n] of nodes) {
    const id = n.group?.id ?? key;
    const members = groups.get(id) ?? [];
    members.push(n);
    groups.set(id, members);
  }
  const apps: ApplicationSuggestion[] = [];
  const groupLimit = 100;
  for (const [groupId, all] of groups) {
    all.sort(order);
    for (let start = 0; start < all.length; start += groupLimit) {
      const members = all.slice(start, start + groupLimit);
      const id = all.length > groupLimit ? groupId + "/" + start : groupId;
      const primary =
        members.find((n) => !n.projectId && isProviderProjectKind(n.kind)) ??
        members.find((n) => !n.projectId) ??
        members[0]!;
      const keys = new Set(members.map(discoveryKey));
      const links = new Set<DiscoveryEdge>();
      // Look upstream through gateways, then to the public edge and DNS.
      // Stop at other workloads and never expand a shared dependency's consumers.
      const queue = members.map((n) => ({ key: discoveryKey(n), depth: 0 }));
      for (const { key, depth } of queue) {
        for (const edge of (depth ? upstream : adjacent).get(key) ?? []) {
          const incoming = edge.target === key;
          const next = incoming ? edge.source : edge.target;
          const node = nodes.get(next)!;
          if (!keys.has(next)) {
            if (
              depth >= 4 ||
              keys.size >= groupLimit ||
              (node.priority > gatewayPriority && node.group && node.group.id !== groupId)
            )
              continue;
            keys.add(next);
            if (incoming && node.priority <= gatewayPriority)
              queue.push({ key: next, depth: depth + 1 });
          }
          links.add(edge);
        }
      }
      const related = Array.from(keys, (k) => nodes.get(k)!).sort(order);
      const name = primary.group?.name ?? primary.name;
      apps.push({
        id,
        name:
          all.length > groupLimit
            ? name + " · " + (start / groupLimit + 1) + "/" + Math.ceil(all.length / groupLimit)
            : name,
        by: primary.group?.by ?? "resource",
        primary,
        members: related,
        edges: [...links],
      });
    }
  }
  return apps.sort((a, b) => order(a.primary, b.primary));
}
