import {
  providerForImportKind,
  providerImportLabel,
  type EcsInspection,
  type EcsResourceSelection,
  type ProviderImport,
  type ProviderImportKind,
} from "./provider-import";

const services = {
  ec2: "ec2",
  cloudfront: "cloudfront",
  lambda: "lambda",
  "lambda-web": "lambda",
  s3: "s3",
  ecs: "ecs",
  alb: "alb",
  rule: "eventbridge",
  schedule: "eventbridge",
  elasticache: "elasticache",
  rds: "rds",
  efs: "efs",
  worker: "worker",
  pages: "cloudflare",
} as const;
export const providerDeliveryKind = (kind: ProviderImportKind) =>
  Object.hasOwn(services, kind)
    ? services[kind as keyof typeof services]
    : providerForImportKind(kind) === "aws"
      ? "aws"
      : "external";

// The same projection powers pre-import ECS review and the project's delivery
// topology. Only observed routes and explicit service assignments create edges.
interface DeliveryGraph {
  nodes: {
    id: string;
    name: string;
    description: string;
    service: ReturnType<typeof providerDeliveryKind> | "origin";
    state: "configured" | "disabled" | "pending" | "failed";
    column: number;
  }[];
  routes: { source: string; target: string; label: string; kind?: "binding" }[];
  warnings: string[];
}

export const ecsResourceKey = ({ kind, id }: Pick<EcsResourceSelection, "kind" | "id">) =>
  kind + "/" + id;

export function ecsDelivery(ecs: EcsInspection) {
  const delivery: DeliveryGraph = { nodes: [], routes: [], warnings: [] };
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
    for (const dep of s.dependsOn.filter((name) =>
      ecs.services.some((other) => other.name === name),
    ))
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
    const id = ecsResourceKey(resource);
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

  return delivery;
}

export function providerDelivery(link: ProviderImport): DeliveryGraph {
  const graph: DeliveryGraph = link.ecs
    ? ecsDelivery(link.ecs)
    : { nodes: [], routes: [], warnings: [] };
  graph.warnings = link.warnings;
  function resource(
    id: string,
    item: Pick<ProviderImport, "kind" | "name" | "region" | "detail" | "status">,
    column: number,
  ) {
    graph.nodes.push({
      id,
      column,
      name: item.name,
      service: providerDeliveryKind(item.kind),
      description: [providerImportLabel(item.kind), item.region, item.detail, item.status]
        .filter(Boolean)
        .join(" · "),
      state: /failed|error/i.test(item.status)
        ? "failed"
        : /disabled|stopped/i.test(item.status)
          ? "disabled"
          : "configured",
    });
  }
  if (!link.ecs) {
    resource("deployment", link, 1);
    // Only use actual provider-reported bindings and origins. A component
    // with the deployment's own name is a detail, not another service.
    for (const [i, component] of link.components.entries()) {
      if (component.name === link.name) continue;
      const id = "component/" + i;
      graph.nodes.push({
        id,
        name: component.name,
        description: component.detail,
        column: 2,
        service: link.kind === "cloudfront" ? "origin" : "external",
        state: "configured",
      });
      graph.routes.push({
        source: "deployment",
        target: id,
        label: component.detail,
        ...(link.kind !== "cloudfront" && { kind: "binding" as const }),
      });
    }
  }
  for (const [i, item] of (link.related ?? []).entries()) resource("related/" + i, item, 2);
  return graph;
}
