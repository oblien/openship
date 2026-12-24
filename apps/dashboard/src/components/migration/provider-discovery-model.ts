import {
  providerDeliveryKind,
  isProviderProjectKind,
  discoveryKey,
  maxRelatedResources,
  providerImportLabel,
  type ApplicationSuggestion,
  type DiscoveryEdge,
  type DiscoveryGraph,
  type DiscoveryResource,
  type ProviderImportKind,
  type ResourceRef,
} from "@repo/core";
import type { ProjectTopologyGraph } from "@/components/topology/model";

export interface DiscoveryChoice {
  name: string;
  primary: DiscoveryResource;
  services: string[];
  related: ResourceRef[];
}
export function eligible(primary: DiscoveryResource, item: DiscoveryResource) {
  // An ECS selection belongs to a single cluster. The existing service picker
  // owns the per-service database and volume assignments in that region.
  if (item.kind === "ecs")
    return primary.kind === "ecs" && item.region === primary.region && item.id === primary.id;
  return !(
    primary.kind === "ecs" &&
    primary.region === item.region &&
    ["rds", "elasticache", "efs"].includes(item.kind)
  );
}
export function defaultMembers(
  app: ApplicationSuggestion,
  primary: DiscoveryResource,
  previous?: Set<string>,
) {
  const selected = new Set([discoveryKey(primary)]);
  let count = 0,
    services = primary.service ? 1 : 0;
  for (const node of app.members) {
    if (node === primary || node.projectId || !eligible(primary, node)) continue;
    if (previous && !previous.has(discoveryKey(node))) continue;
    if (node.service ? ++services > 100 : ++count > maxRelatedResources) continue;
    selected.add(discoveryKey(node));
  }
  return selected;
}
/** Only real links to the current selection can draw a line in the preview.
 * A shared tag is useful evidence for grouping, but says nothing about traffic. */
export function projectMatches(graph: DiscoveryGraph, selected: Set<string>) {
  const edges = new Set<DiscoveryEdge>();
  const neighbors = new Map<string, { edge: DiscoveryEdge; peer: DiscoveryResource }>();
  const groups = new Set<string>();
  for (const key of selected) {
    const peer = graph.nodes.get(key);
    if (!peer) continue;
    if (peer.group) groups.add(peer.group.id);
    for (const edge of graph.adjacent.get(key) ?? []) {
      const other = edge.source === key ? edge.target : edge.source;
      if (selected.has(other)) edges.add(edge);
      const known = neighbors.get(other);
      if (!known || (known.edge.inferred && !edge.inferred)) neighbors.set(other, { edge, peer });
    }
  }
  const match = (node: DiscoveryResource) => {
    const neighbor = neighbors.get(discoveryKey(node));
    const group = node.group && groups.has(node.group.id) ? node.group : undefined;
    return { neighbor, group, rank: neighbor ? (neighbor.edge.inferred ? 2 : 3) : group ? 1 : 0 };
  };
  // If the user starts with a certificate, database or zone, offer a single
  // connected application. A shared dependency cannot pick between several.
  const deployments = [...neighbors.keys()].flatMap((key) => {
    const node = graph.nodes.get(key);
    return node && !node.projectId && isProviderProjectKind(node.kind) ? [node] : [];
  });
  return {
    edges: [...edges],
    match,
    soleDeployment: deployments.length === 1 ? deployments[0] : undefined,
  };
}

export function discoveryChoice(
  app: ApplicationSuggestion,
  primary: DiscoveryResource,
  selected: Set<string>,
): DiscoveryChoice {
  const members = app.members.filter((n) => selected.has(discoveryKey(n)) && eligible(primary, n));
  return {
    primary,
    name: app.by === "resource" ? primary.name : app.name,
    services: members.flatMap((n) => (n.service ? [n.service] : [])),
    related: members
      .filter((n) => n !== primary && !n.service)
      .map(({ kind, region, id }) => ({ kind, region, id })),
  };
}

export function discoveryTopology(
  app: ApplicationSuggestion,
  inferred: string,
): ProjectTopologyGraph {
  const ids = new Map(app.members.map((n, i) => [discoveryKey(n), "resource-" + i]));
  return {
    nodes: app.members.map((n) => ({
      id: ids.get(discoveryKey(n))!,
      kind: "delivery",
      projectId: app.id,
      deliveryService: providerDeliveryKind(n.kind),
      name: n.name,
      description: [providerImportLabel(n.kind), n.region, n.detail ?? n.status]
        .filter(Boolean)
        .join(" · "),
      tone: ["route53", "alb", "cloudfront", "apigateway", "apigatewayv2"].includes(n.kind)
        ? "edge"
        : "service",
      state: "configured",
    })),
    edges: app.edges.map((e, i) => ({
      id: "relationship-" + i,
      source: ids.get(e.source)!,
      target: ids.get(e.target)!,
      scope: "delivery",
      readOnly: true,
      label: e.inferred ? e.label + " · " + inferred : e.label,
      description: e.label,
      kind: "binding",
    })),
  };
}
