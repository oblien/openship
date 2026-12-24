import {
  ECSClient,
  ListServicesCommand,
  DescribeServicesCommand,
  DescribeTaskDefinitionCommand,
  type Service,
  type TaskDefinition,
} from "@aws-sdk/client-ecs";
import {
  ConflictError,
  mapConcurrent,
  validateImageReference,
  type EcsSelection,
  type EcsInspection,
  type ProviderInspection,
  type ImportDataKind,
  type ImportedEcsService,
} from "@repo/core";
import { variableNames } from "../provider-import";
import { pages, usingClient } from "./import-utils";
import { dataInventory, type Config, type Request } from "./import-data";
import { routeRules } from "./import-routes";

const kinds: ImportDataKind[] = ["rds", "elasticache", "efs"];
const distinct = (values: string[]) => [...new Set(values)].sort();
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
const size = (value?: string) =>
  value && /^[1-9]\d{0,7}$/.test(value) ? Number(value) : undefined;
const changed = (): never => {
  throw new ConflictError("The selected ECS resources changed.");
};

// Extract only exact hosts for matching. Substrings (e.g. a password or a
// query parameter containing a hostname) are not evidence of an association.
export function dependencies(task: TaskDefinition) {
  const hosts = new Set<string>();
  const volumes = new Set<string>();
  for (const container of task.containerDefinitions ?? []) {
    for (const { value } of container.environment ?? []) {
      if (!value) continue;
      const endpoint = value.replace(/^jdbc:/, "");
      if (/^[a-z0-9._-]+(?::[0-9]+)?$/i.test(endpoint)) {
        hosts.add(endpoint.split(":")[0]!.toLowerCase());
      } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint)) {
        try {
          hosts.add(new URL(endpoint).hostname.toLowerCase());
        } catch {
          /* not a URL */
        }
      }
    }
    for (const mount of container.mountPoints ?? []) {
      const id = task.volumes?.find((v) => v.name === mount.sourceVolume)?.efsVolumeConfiguration
        ?.fileSystemId;
      if (id) volumes.add(id);
    }
  }
  return { hosts, volumes };
}

export async function describeClusterServices(
  cluster: string,
  config: Config,
  request: Request,
  selection?: EcsSelection,
  budget?: { remaining: number; limited: () => void },
) {
  return usingClient(new ECSClient(config), async (c) => {
    const arns = await pages<string>(async (nextToken) => {
      const d = await c.send(
        new ListServicesCommand({ cluster, nextToken, maxResults: 100 }),
        request,
      );
      return [d.serviceArns, d.nextToken];
    });
    if (budget) {
      if (arns.length > budget.remaining) {
        arns.length = budget.remaining;
        budget.limited();
      }
      budget.remaining -= arns.length;
    }
    const index = new Map(arns.map((arn) => [arn.split("/").pop()!, arn]));
    const selected = selection
      ? selection.services.map((name) => index.get(name) ?? changed())
      : arns;
    if (new Set(selected).size !== selected.length) changed();
    const batches: string[][] = [];
    selected.sort();
    for (let i = 0; i < selected.length; i += 10) batches.push(selected.slice(i, i + 10));
    const services = (
      await mapConcurrent(batches, 3, async (batch) => {
        const d = await c.send(new DescribeServicesCommand({ cluster, services: batch }), request);
        if (d.failures?.length || d.services?.length !== batch.length) return changed();
        for (const s of d.services) {
          if (
            !s.serviceName ||
            !batch.includes(index.get(s.serviceName)!) ||
            (s.serviceArn && s.serviceArn !== index.get(s.serviceName)) ||
            (s.clusterArn && s.clusterArn !== cluster) ||
            (s.status && s.status !== "ACTIVE")
          )
            changed();
        }
        return d.services;
      })
    )
      .flat()
      .sort((a, b) => a.serviceName!.localeCompare(b.serviceName!));
    if (new Set(services.map((s) => s.serviceName)).size !== selected.length) changed();
    const revisions = distinct(
      services.flatMap((s) => (s.taskDefinition ? [s.taskDefinition] : [])),
    );
    const definitions = new Map(
      await mapConcurrent(revisions, 4, async (taskDefinition) => {
        try {
          const d = await c.send(new DescribeTaskDefinitionCommand({ taskDefinition }), request);
          if (
            !d.taskDefinition ||
            (d.taskDefinition.taskDefinitionArn &&
              d.taskDefinition.taskDefinitionArn !== taskDefinition)
          )
            return changed();
          return [taskDefinition, d.taskDefinition] as const;
        } catch (error) {
          if (selection) throw error;
          return [taskDefinition, undefined] as const;
        }
      }),
    );
    return services.map((service) => ({
      service,
      id: index.get(service.serviceName!)!,
      task: definitions.get(service.taskDefinition ?? ""),
    }));
  });
}

function workload(s: Service, id: string, task: TaskDefinition | undefined): ImportedEcsService {
  const launch =
    s.launchType ??
    distinct(
      s.capacityProviderStrategy?.flatMap((p) =>
        p.capacityProvider ? [p.capacityProvider] : [],
      ) ?? [],
    ).join(" / ");
  return {
    id,
    name: s.serviceName!,
    createdAt: s.createdAt?.toISOString(),
    revision: s.taskDefinition,
    launch: launch || "ECS",
    desired: s.desiredCount ?? 0,
    running: s.runningCount ?? 0,
    cpu: size(task?.cpu),
    memory: size(task?.memory),
    dependsOn: [],
    routes: (s.loadBalancers ?? []).map((b) => ({
      target: b.targetGroupArn?.split("/")[1] ?? b.loadBalancerName ?? "Load balancer",
      port: b.containerPort ?? 0,
      container: b.containerName ?? "",
      rules: [],
    })),
    containers: (task?.containerDefinitions ?? [])
      .map((def) => ({
        name: def.name!,
        image: def.image && !validateImageReference(def.image) ? def.image : undefined,
        ports: distinct(
          (def.portMappings ?? []).flatMap((p) =>
            p.containerPortRange || p.containerPort
              ? [`${p.containerPortRange ?? p.containerPort}/${p.protocol ?? "tcp"}`]
              : [],
          ),
        ),
        variables: variableNames(
          [...(def.environment ?? []), ...(def.secrets ?? [])].map((v) => v.name),
        ),
        customStartup: !!(def.command?.length || def.entryPoint?.length),
        storage: !!(def.mountPoints?.length || def.volumesFrom?.length),
      }))
      .sort(byName),
  };
}

export async function inspectCluster(
  view: ProviderInspection,
  config: Config,
  request: Request,
  selection?: EcsSelection,
) {
  const rows = await describeClusterServices(view.id, config, request, selection);
  const services = rows.map(({ service, id, task }) => workload(service, id, task));
  const matches = rows.map(({ task }) => dependencies(task ?? {}));
  if (rows.some((row) => !row.task))
    view.warnings.push("Some task definitions were unavailable. Check ecs:DescribeTaskDefinition.");
  // Service Connect aliases can repeat across namespaces. Only infer a
  // service edge when the name has a single owner in this selection.
  const aliases = new Map<string, string | null>();
  for (const { service } of rows) {
    const primary = service.deployments?.find((d) => d.status === "PRIMARY");
    for (const entry of primary?.serviceConnectConfiguration?.services ?? []) {
      for (const alias of entry.clientAliases ?? []) {
        const host = alias.dnsName?.toLowerCase();
        if (!host) continue;
        const previous = aliases.get(host);
        aliases.set(
          host,
          previous === undefined || previous === service.serviceName ? service.serviceName! : null,
        );
      }
    }
  }
  const arns = rows.flatMap(
    ({ service }) =>
      service.loadBalancers?.flatMap((lb) => (lb.targetGroupArn ? [lb.targetGroupArn] : [])) ?? [],
  );
  const requested = kinds.filter((kind) =>
    selection ? selection.resources.some((item) => item.kind === kind) : rows.length > 0,
  );
  const [inventory, [routing]] = await Promise.all([
    Promise.allSettled(
      requested.map((kind) =>
        dataInventory(kind, config, request, (name) => {
          view.warnings.push("Could not list " + name + ". Refresh to check again.");
        }),
      ),
    ),
    Promise.allSettled([routeRules(arns, config, request)]),
  ]);
  const rules = routing.status === "fulfilled" ? routing.value : undefined;
  if (!rules)
    view.warnings.push(
      "Listener rules could not be read. Only the attached load balancer targets are shown.",
    );
  for (const [i, { service: s }] of rows.entries()) {
    const entry = services[i]!;
    entry.dependsOn = distinct(
      [...matches[i]!.hosts].flatMap((host) => {
        const name = aliases.get(host);
        return name && name !== entry.name ? [name] : [];
      }),
    );
    for (const [j, lb] of (s.loadBalancers ?? []).entries()) {
      entry.routes[j]!.rules = distinct([...(rules?.get(lb.targetGroupArn ?? "") ?? [])]);
    }
    entry.routes.sort((a, b) => a.target.localeCompare(b.target) || a.port - b.port);
    view.components.push({
      name: entry.name,
      detail: `${entry.running}/${entry.desired} running · ${entry.launch}`,
    });
    view.variables.push(...entry.containers.flatMap((c) => c.variables));
    for (const r of s.deployments ?? []) {
      if (r.id)
        view.releases.push({
          id: r.id,
          createdAt: r.createdAt?.toISOString(),
          detail: [entry.name, r.rolloutState ?? r.status].filter(Boolean).join(" · "),
        });
    }
  }
  view.variables = variableNames(view.variables);
  view.releases.sort(
    (a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.id.localeCompare(b.id),
  );
  const resources: EcsInspection["resources"] = [];
  for (const [i, result] of inventory.entries()) {
    const kind = requested[i]!;
    if (result.status === "rejected") {
      if (selection) throw result.reason;
      view.warnings.push(`Could not list ${kind.toUpperCase()} resources. Refresh to check again.`);
      continue;
    }
    for (const { resource, endpoints } of result.value) {
      const linked = selection?.resources.find((r) => r.kind === kind && r.id === resource.id);
      if (selection && !linked) continue;
      const names = services
        .filter((s, j) =>
          linked
            ? linked.services.includes(s.name)
            : kind === "efs"
              ? matches[j]!.volumes.has(resource.id)
              : endpoints.some((e) => matches[j]!.hosts.has(e)),
        )
        .map((s) => s.name);
      if (linked && (!names.length || names.length !== linked.services.length)) changed();
      resources.push({ ...resource, kind, services: names });
    }
  }
  if (selection && resources.length !== selection.resources.length) changed();
  resources.sort((a, b) => byName(a, b) || a.id.localeCompare(b.id));
  view.warnings.sort();
  view.ecs = { services, resources };
}
