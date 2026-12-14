import {
  CloudFrontClient,
  ListVpcOriginsCommand,
  type DistributionSummary,
} from "@aws-sdk/client-cloudfront";
import {
  LambdaClient,
  ListEventSourceMappingsCommand,
  type FunctionConfiguration,
} from "@aws-sdk/client-lambda";
import { awsFargateHourlyUsd, mapConcurrent, type ProviderResource } from "@repo/core";
import { describeClusterServices, dependencies } from "../import-ecs";
import type { Config, Request } from "../import-data";
import { pages, usingClient } from "../import-utils";
import {
  certificate,
  dns,
  functionRef,
  ref,
  taskRef,
  type DiscoveryIndex,
  type Target,
} from "./indexing";

export function recordDistribution(index: DiscoveryIndex, d: DistributionSummary) {
  if (!d.Id || !d.DomainName) return;
  const targets = [certificate(d.ViewerCertificate?.ACMCertificateArn)];
  for (const origin of d.Origins?.Items ?? []) {
    targets.push(ref(dns(origin.DomainName), "Origin"));
    const id = origin.VpcOriginConfig?.VpcOriginId;
    if (id) index.vpcOrigins.set(d.Id, [...(index.vpcOrigins.get(d.Id) ?? []), id]);
    const bucket = origin.DomainName?.match(
      /^(.+)\.s3(?:[.-]website)?(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/i,
    )?.[1];
    if (bucket) targets.push(ref("arn:aws:s3:::" + bucket, "Origin"));
  }
  index.add(
    "cloudfront",
    {
      id: d.Id,
      name: d.Aliases?.Items?.[0] ?? d.DomainName,
      status: d.Enabled ? (d.Status ?? "Available") : "Disabled",
      detail: d.DomainName,
    },
    { aliases: [d.ARN, dns(d.DomainName)], targets },
  );
}
export async function vpcOrigins(index: DiscoveryIndex, config: Config, request: Request) {
  if (!index.vpcOrigins.size) return;
  await usingClient(new CloudFrontClient(config), async (c) => {
    const origins = await pages(async (Marker) => {
      const d = await c.send(new ListVpcOriginsCommand({ Marker }), request);
      return [d.VpcOriginList?.Items, d.VpcOriginList?.NextMarker];
    });
    const byId = new Map(origins.map((o) => [o.Id, o.OriginEndpointArn]));
    for (const [source, ids] of index.vpcOrigins)
      for (const id of ids) index.addTarget(source, ref(byId.get(id), "Origin"));
  });
}

// Only recognize structured AWS identifiers. These candidates are resolved
// inside the adapter against the observed regional inventory.
function bindings(index: DiscoveryIndex, environment: Record<string, string>): Target[] {
  const found: Target[] = [];
  for (const [key, value] of Object.entries(environment)) {
    if (!value || value.length > 2048) continue;
    const table = /^(?:[A-Z0-9_]*_)?TABLE(?:_NAME)?$/i.test(key) && /^[\w.-]{3,255}$/.test(value);
    const queue = value.match(/^https:\/\/sqs\.([a-z0-9-]+)\.amazonaws\.com\/(\d{12})\/([\w.-]+)$/);
    const target = table
      ? "arn:aws:dynamodb:" + index.region + ":" + index.account + ":table/" + value
      : queue
        ? "arn:aws:sqs:" + queue[1] + ":" + queue[2] + ":" + queue[3]
        : /^arn:aws:(?:sns|sqs|dynamodb):[a-z0-9-]+:\d{12}:[\w./-]+$/.test(value)
          ? value
          : undefined;
    if (target) found.push({ ref: target, label: "Binding", inferred: true });
  }
  return found;
}
export function recordFunction(index: DiscoveryIndex, fn: FunctionConfiguration) {
  if (!fn.FunctionArn || !fn.FunctionName) return;
  const env = fn.Environment?.Variables ?? {};
  const matches = dependencies({
    containerDefinitions: [
      { environment: Object.entries(env).map(([name, value]) => ({ name, value })) },
    ],
  });
  index.add(
    "lambda",
    {
      id: fn.FunctionArn,
      name: fn.FunctionName,
      status: fn.State ?? "Available",
      detail: fn.Runtime ?? fn.PackageType,
    },
    {
      targets: [
        ...bindings(index, env),
        ...[...matches.hosts].map((host) => ({
          ref: dns(host),
          label: "Endpoint",
          inferred: true,
        })),
      ],
    },
  );
}
export async function eventSources(index: DiscoveryIndex, config: Config, request: Request) {
  await usingClient(new LambdaClient(config), async (c) => {
    const mappings = await pages(async (Marker) => {
      const d = await c.send(
        new ListEventSourceMappingsCommand({ Marker, MaxItems: 100 }),
        request,
      );
      return [d.EventSourceMappings, d.NextMarker];
    });
    for (const mapping of mappings) {
      const source = mapping.EventSourceArn?.split("/stream/")[0];
      if (source) index.addTarget(source, ref(functionRef(mapping.FunctionArn), "Event source"));
    }
  });
}
export async function discoverServices(
  index: DiscoveryIndex,
  config: Config,
  request: Request,
  clusters: ProviderResource[],
) {
  if (clusters.length > 100) index.limited("ECS clusters");
  const budget = { remaining: 500, limited: () => index.limited("ECS services") };
  await mapConcurrent(clusters.slice(0, 100), 2, (cluster) =>
    index.attempt("ECS services", async () => {
      if (!budget.remaining) {
        budget.limited();
        return;
      }
      const rows = await describeClusterServices(cluster.id, config, request, undefined, budget);
      for (const { service: s, task, id } of rows) {
        if (!task)
          index.issues.set("ECS task definitions", {
            source: "ECS task definitions",
            reason: "unavailable",
          });
        const matches = dependencies(task ?? {});
        const aliases = [id, taskRef(cluster.id, s.taskDefinition)];
        const connect = s.deployments?.find(
          (d) => d.status === "PRIMARY",
        )?.serviceConnectConfiguration;
        const serviceAlias = (host: string) => "connect:" + cluster.id + ":" + host.toLowerCase();
        for (const svc of connect?.services ?? [])
          for (const alias of svc.clientAliases ?? [])
            if (alias.dnsName) aliases.push(serviceAlias(alias.dnsName));
        const targets: Target[] = [];
        for (const lb of s.loadBalancers ?? [])
          targets.push(ref(lb.targetGroupArn, "Routes", true));
        for (const volume of matches.volumes) targets.push(ref(volume, "Mount"));
        for (const host of matches.hosts) {
          targets.push(
            { ref: dns(host), label: "Endpoint", inferred: true },
            { ref: serviceAlias(host), label: "Service Connect", inferred: true },
          );
        }
        for (const c of task?.containerDefinitions ?? []) {
          const values = Object.fromEntries(
            (c.environment ?? []).flatMap((v) => (v.name && v.value ? [[v.name, v.value]] : [])),
          );
          targets.push(...bindings(index, values));
        }
        const regular = s.capacityProviderStrategy?.length
          ? s.capacityProviderStrategy.every((p) => p.capacityProvider === "FARGATE")
          : s.launchType === "FARGATE";
        const cpu = Number(task?.cpu),
          memory = Number(task?.memory);
        const hourly =
          regular &&
          cpu > 0 &&
          memory > 0 &&
          Number.isFinite(cpu + memory) &&
          (!task?.runtimePlatform?.operatingSystemFamily ||
            task.runtimePlatform.operatingSystemFamily === "LINUX") &&
          task?.runtimePlatform?.cpuArchitecture !== "ARM64"
            ? awsFargateHourlyUsd(cpu, memory)
            : undefined;
        index.add(
          "ecs",
          {
            ...cluster,
            name: s.serviceName!,
            status: s.status ?? "Available",
            detail: cluster.name + " · " + (s.runningCount ?? 0) + "/" + (s.desiredCount ?? 0),
          },
          {
            service: s.serviceName,
            aliases,
            targets,
            monthlyUsd:
              hourly !== undefined && s.desiredCount !== undefined
                ? hourly * 730 * s.desiredCount
                : undefined,
          },
        );
      }
    }),
  );
}
