import type { AwsComposeService } from "./aws-compose";

/** Only the resource relationships stored in a Compose stack's Node outputs.
 * Neither the build context nor any environment values enter the graph. */
export type AwsComposeBinding = Pick<
  AwsComposeService,
  "name" | "target" | "path" | "hostnames" | "dependsOn" | "efs"
>;

type State = "configured" | "pending" | "disabled" | "failed";
type Resource = {
  id: string;
  name: string;
  service: "cloudfront" | "alb" | "efs" | "eventbridge" | "ecs" | "rds" | "elasticache" | "external";
  description: string;
  column: number;
  state: State;
};

export type AwsComposeResource = AwsComposeBinding & {
  description: string;
  state?: State;
  schedule?: string;
};

/** The preview supplies planned descriptions. The AWS adapter supplies verified
 * endpoints and observed state. Both use the same identities and edges. */
export function awsComposeTopology({
  ingress,
  fileSystem,
  services,
}: {
  ingress?: { domain: string; loadBalancer: string; state?: State };
  fileSystem?: string;
  services: AwsComposeResource[];
}) {
  const nodes: Resource[] = [];
  const routes: { source: string; target: string; label: string }[] = [];
  if (ingress) {
    nodes.push(
      {
        id: "distribution",
        name: "Amazon CloudFront",
        service: "cloudfront",
        description: ingress.domain,
        column: 1,
        state: ingress.state ?? "configured",
      },
      {
        id: "alb",
        name: "Application Load Balancer",
        service: "alb",
        description: ingress.loadBalancer,
        column: 2,
        state: "configured",
      },
    );
    routes.push({ source: "distribution", target: "alb", label: "Private VPC origin" });
  }
  if (fileSystem) {
    nodes.push({
      id: "efs",
      name: "Amazon EFS",
      service: "efs",
      description: fileSystem,
      column: 4,
      state: "configured",
    });
  }
  const task = (name: string) => "service:" + name;
  for (const binding of services) {
    const { name, target, path, description, state = "configured" } = binding;
    const id = task(name);
    if (target === "postgres" || target === "mysql" || target === "valkey" || target === "existing") {
      nodes.push({
        id,
        name,
        description,
        column: 4,
        state,
        service: target === "existing" ? "external" : target === "valkey" ? "elasticache" : "rds",
      });
      continue;
    }
    if (target === "schedule") {
      nodes.push({
        id: "trigger:" + name,
        name: "EventBridge Scheduler",
        service: "eventbridge",
        description: binding.schedule ?? name,
        column: 2,
        state,
      });
      routes.push({ source: "trigger:" + name, target: id, label: "Run task" });
    }
    nodes.push({ id, name, service: "ecs", column: 3, description, state });
    if (path && ingress) {
      const label = binding.hostnames?.map((host) => host + path).join(", ") ?? path;
      routes.push({ source: "alb", target: id, label });
    }
    if (binding.efs && fileSystem) routes.push({ source: id, target: "efs", label: "Mounted volume" });
    for (const dependency of binding.dependsOn)
      routes.push({ source: id, target: task(dependency), label: "Depends on" });
  }
  return { nodes, routes, warnings: [] as string[] };
}
