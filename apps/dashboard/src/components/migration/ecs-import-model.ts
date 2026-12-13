import type { EcsInspection, EcsSelection, EcsResourceSelection } from "@repo/core";
import { ecsDelivery, ecsResourceKey as resourceKey } from "@repo/core";
import { buildProjectTopology } from "@/components/topology/model";

export { resourceKey };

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
  const delivery = ecsDelivery(ecs);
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
