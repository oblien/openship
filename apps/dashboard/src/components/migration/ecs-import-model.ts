import type { EcsInspection, EcsSelection, EcsResourceSelection } from "@repo/core";
import type { DeliveryTopology } from "@repo/contracts";
import { buildProjectTopology } from "@/components/topology/model";

export const resourceKey = ({ kind, id }: Pick<EcsResourceSelection, "kind" | "id">) =>
  kind + "/" + id;

// Keep a user's explicit edits even when they temporarily deselect a service.
// Only active edges leave the picker.
export function selectedEcs(
  ecs: EcsInspection,
  selected: Set<string>,
  changes: Map<string, Set<string>>,
): EcsSelection {
  const services = ecs.services
    .filter((s) => !s.projectId && selected.has(s.name))
    .map((s) => s.name);
  return {
    services,
    resources: ecs.resources.flatMap((resource) => {
      const assignments = changes.get(resourceKey(resource)) ?? new Set(resource.services);
      const names = services.filter((name) => assignments.has(name));
      return names.length ? [{ kind: resource.kind, id: resource.id, services: names }] : [];
    }),
  };
}

export function importTopology(ecs: EcsInspection) {
  const delivery: DeliveryTopology = { nodes: [], routes: [], warnings: [] };
  const serviceId = (name: string) => "service/" + name;
  for (const s of ecs.services) {
    const id = serviceId(s.name);
    delivery.nodes.push({
      id,
      name: s.name,
      column: 1,
      service: "ecs",
      description: [
        s.launch,
        `${s.running}/${s.desired}`,
        ...s.containers.map((c) => c.image ?? c.name),
      ].join(" · "),
      state: s.desired === 0 ? "disabled" : s.running < s.desired ? "pending" : "configured",
    });
    for (const dep of s.dependsOn)
      delivery.routes.push({ source: id, target: serviceId(dep), label: "Service Connect" });
    for (const [index, route] of s.routes.entries()) {
      const source = `target/${s.name}/${index}`;
      delivery.nodes.push({
        id: source,
        name: route.target,
        service: "alb",
        column: 0,
        description: route.rules.join(", ") || route.target,
        state: "configured",
      });
      delivery.routes.push({ source, target: id, label: `${route.container}:${route.port}` });
    }
  }
  for (const resource of ecs.resources) {
    const id = resourceKey(resource);
    delivery.nodes.push({
      id,
      name: resource.name,
      column: 2,
      description: resource.detail || resource.status,
      service: resource.kind,
      state: "configured",
    });
    for (const service of resource.services)
      delivery.routes.push({
        source: serviceId(service),
        target: id,
        label: resource.kind === "efs" ? "EFS" : resource.kind === "rds" ? "RDS" : "ElastiCache",
      });
  }
  return buildProjectTopology({
    project: {
      id: "ecs-import",
      name: "ECS",
      framework: "docker-compose",
      projectType: "services",
      deployTarget: "aws",
    },
    delivery,
    services: [],
    containers: null,
    connections: [],
  });
}
