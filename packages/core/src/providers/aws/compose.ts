import type { AwsBuildSize } from "./release";
import { isValidCustomHostname, isWildcardHostname } from "../../utils";

export const AWS_COMPOSE_TARGETS = [
  "fargate",
  "postgres",
  "mysql",
  "valkey",
  "existing",
  "schedule",
  "job",
] as const;
export interface AwsComposeOptions {
  services: Record<string, AwsComposeOverride>;
  confirmed: boolean;
}
export interface AwsComposeOverride {
  target: (typeof AWS_COMPOSE_TARGETS)[number];
  cpu?: number;
  memory?: number;
  replicas?: number;
  port?: number;
  path?: string;
  /** Without hostnames the path is shared by the distribution's default domains. */
  hostnames?: string[];
  schedule?: string;
  endpoint?: string;
  storageGiB?: number;
  efs?: boolean;
  healthPath?: string;
  databaseMode?: "rds" | "aurora";
}
export interface AwsComposeService extends AwsComposeOverride {
  name: string;
  cpu: number;
  memory: number;
  replicas: number;
  ports: number[];
  storageGiB: number;
  volumes: { name: string; path: string; readOnly: boolean }[];
  database?: string;
  username?: string;
  dependsOn: string[];
  command?: string[];
  entrypoint?: string[];
  healthCheck?: string[];
  healthInterval?: number;
  healthTimeout?: number;
  healthRetries?: number;
  healthStartPeriod?: number;
  stopTimeout?: number;
  image?: string;
  secretKeys: string[];
  secretVersion?: string;
  build?: string;
  dockerfile?: string;
  buildArgs?: Record<string, string>;
  rebuild: boolean;
  selected?: boolean;
  revision?: string;
}
export interface AwsComposePlan {
  services: AwsComposeService[];
  previousImages?: Record<string, string>;
}

export const AWS_FARGATE_CPUS = [256, 512, 1024, 2048, 4096] as const;
export function awsFargateMemoryOptions(cpu: number): number[] {
  if (cpu === 256) return [512, 1024, 2048];
  const range =
    cpu === 512
      ? [1, 4]
      : cpu === 1024
        ? [2, 8]
        : cpu === 2048
          ? [4, 16]
          : cpu === 4096
            ? [8, 30]
            : null;
  return range
    ? Array.from({ length: range[1] - range[0] + 1 }, (_, i) => (range[0] + i) * 1024)
    : [];
}
export function recommendedAwsComposeTarget(image?: string): AwsComposeOverride["target"] {
  const repo = image?.split("/").pop()?.split(/[:@]/)[0];
  switch (repo) {
    case "mysql":
    case "postgres":
      return repo;
    case "redis":
    case "valkey":
      return "valkey";
    default:
      return "fargate";
  }
}
export function awsComposePublic(options?: AwsComposeOptions) {
  return Object.values(options?.services ?? {}).some(
    (s) => s.target === "fargate" && !s.hostnames && s.path === "/",
  );
}

export type AwsComposeRoute = { name: string; path: string } &
  Pick<AwsComposeOverride, "port" | "healthPath" | "hostnames">;

/** Compare saved routes with the deployed revision without exposing its environment. */
export function awsComposeRoutes(options?: AwsComposeOptions): AwsComposeRoute[] {
  return Object.entries(options?.services ?? {}).flatMap(([name, service]) =>
    service.target === "fargate" && service.path
      ? [{ name, path: service.path, port: service.port, healthPath: service.healthPath || undefined,
          hostnames: service.hostnames?.slice().sort() }]
      : [],
  ).sort((a, b) => a.name.localeCompare(b.name));
}

/** Replace only public routing. Ignore any unrelated fields supplied by a client. */
export function withAwsComposeRoutes(options: AwsComposeOptions, routes: AwsComposeRoute[]): AwsComposeOptions {
  const services = { ...options.services };
  for (const [name, service] of Object.entries(services)) {
    if (service.target !== "fargate" || !service.path) continue;
    const { path, port, hostnames, healthPath, ...rest } = service;
    services[name] = rest;
  }
  const seen = new Set<string>();
  for (const { name, path, port, hostnames, healthPath } of routes) {
    if (!Object.hasOwn(services, name) || services[name]?.target !== "fargate" || seen.has(name))
      throw new Error("Choose each running app only once.");
    seen.add(name);
    services[name] = { ...services[name]!, path, port, healthPath: healthPath || undefined,
      hostnames: hostnames?.map(host => host.toLowerCase()).sort() };
  }
  return { ...options, services };
}

export function changedAwsRoutes(saved: AwsComposeRoute[], live: AwsComposeRoute[] | undefined) {
  const changed = new Set<string>();
  if (!live) return changed;
  const remaining = new Map(live.map(route => [route.name, route]));
  for (const route of saved) {
    const previous = remaining.get(route.name);
    if (!previous || previous.path !== route.path || previous.port !== route.port ||
        previous.healthPath !== route.healthPath ||
        previous.hostnames?.join(",") !== route.hostnames?.join(",")) {
      changed.add(route.name);
    }
    remaining.delete(route.name);
  }
  for (const name of remaining.keys()) changed.add(name);
  return changed;
}

/** A service-specific alias must never replace the shared project's base URL. */
export function awsComposePrimaryDomain(
  options: AwsComposeOptions | undefined,
  candidates: string[],
) {
  const dedicated = new Set(
    Object.values(options?.services ?? {}).flatMap(
      (service) => service.hostnames?.map((host) => host.toLowerCase()) ?? [],
    ),
  );
  return candidates.find((host) => !dedicated.has(host.toLowerCase()));
}

const validPath = (s: string) =>
  /^\/(?:[a-zA-Z0-9_.~-]+(?:\/[a-zA-Z0-9_.~-]+)*)?$/.test(s) &&
  s.length <= 126 &&
  !s.split("/").some((p) => p === "." || p === "..");
const validHost = (s: string) =>
  s.length <= 253 &&
  s.includes(".") &&
  s.split(".").every((p) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p));
const inRange = (v: number, min: number, max: number) =>
  Number.isInteger(v) && v >= min && v <= max;

export function awsComposeConfigurationIssue(options: AwsComposeOptions): string | undefined {
  const services = Object.entries(options?.services ?? {});
  if (!services.length || services.length > 32) return "Choose between 1 and 32 Compose services.";
  let tasks = 0;
  for (const [name, s] of services) {
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name) || name in Object.prototype)
      return "Use lowercase service names with digits, hyphens or underscores, up to 63 characters.";
    if (!s || !AWS_COMPOSE_TARGETS.includes(s.target)) return name + " needs a destination.";
    if (s.target === "existing" && !validHost(s.endpoint ?? ""))
      return name + " needs an existing hostname without a protocol or port.";
    if (s.target === "postgres" || s.target === "mysql") {
      if (!inRange(s.storageGiB ?? 20, 20, 1024)) return name + " needs 20–1024 GiB of storage.";
    }
    if (s.target === "fargate" || s.target === "schedule" || s.target === "job") {
      tasks++;
      const cpu = s.cpu ?? 256;
      if (!awsFargateMemoryOptions(cpu).includes(s.memory ?? 512))
        return name + " needs a supported Fargate CPU and memory combination.";
      if (!inRange(s.replicas ?? 1, 1, s.target === "fargate" ? 20 : 1))
        return name + " needs a valid task count.";
      if (
        s.target === "schedule" &&
        !/^(?:rate\((?:1 (?:minute|hour|day)|(?:[2-9]|[1-9]\d+) (?:minutes|hours|days))\)|cron\((?:[\d*?,/#LW-]+ ){5}[\d*?,/#LW-]+\))$/.test(
          s.schedule ?? "",
        )
      )
        return (
          name + " needs an EventBridge schedule such as rate(5 minutes) or cron(0 8 * * ? *)."
        );
    }
  }
  if (!tasks) return "Include at least one app, worker or task.";
}

export function awsComposeRoutingIssue(options: AwsComposeOptions): string | undefined {
  const paths = new Set<string>();
  const hosts = new Set<string>();
  for (const [name, s] of Object.entries(options.services)) {
    if (s.port !== undefined && !inRange(s.port, 1, 65535))
      return name + " needs a valid container port.";
    if (s.path === undefined) {
      if (s.hostnames) return name + " needs a public route before assigning domains.";
      continue;
    }
    if (!s.path) return "Choose a public path for " + name + " or turn off public HTTPS.";
    if (
      s.target !== "fargate" ||
      !s.port ||
      !validPath(s.path) ||
      (!s.hostnames && paths.has(s.path))
    )
      return name + " needs a unique public path and a container port.";
    if (s.healthPath && !validPath(s.healthPath)) return name + " needs a valid health check path.";
    if (s.hostnames === undefined) {
      paths.add(s.path);
      continue;
    }
    if (!Array.isArray(s.hostnames) || !s.hostnames.length)
      return "Choose a domain for " + name + ".";
    for (const host of s.hostnames) {
      if (
        typeof host !== "string" ||
        host.length > 128 ||
        !isValidCustomHostname(host) ||
        isWildcardHostname(host) ||
        !/[a-z]/i.test(host.split(".").pop()!)
      )
        return "Choose a valid domain for " + name + ".";
      if (hosts.has(host.toLowerCase())) return "Assign each custom domain to only one service.";
      hosts.add(host.toLowerCase());
    }
  }
  if ((paths.size || hosts.size) && !paths.has("/"))
    return "Choose a public service for the root path (/).";
  if (paths.size + hosts.size > 100) return "Use at most 100 load balancer rules.";
}

export function awsComposeIssue(options: AwsComposeOptions): string | undefined {
  return awsComposeConfigurationIssue(options) ?? awsComposeRoutingIssue(options);
}

// Shared reference rates for projected deployments and discovered capacity.
export function awsFargateHourlyUsd(cpu: number, memory: number) {
  return (cpu / 1024) * 0.04048 + (memory / 1024) * 0.004445;
}
export const awsLoadBalancerHourlyUsd = 0.0225;

// Comparable monthly baseline in N. Virginia. Metered usage is modelled separately
// from always-on capacity. Keep these assumptions visible in the review.
export function estimateAwsCompose(
  options: AwsComposeOptions,
  usage: {
    builds?: number;
    minutes?: number;
    requests?: number;
    transferGB?: number;
    region?: string;
    buildSize?: AwsBuildSize;
    buildMinuteUsd?: number;
  } = {},
) {
  const items: { name: string; low: number; high: number }[] = [];
  const add = (name: string, low: number, high = low) => items.push({ name, low, high });
  const builds = usage.builds ?? 30;
  const hours = 730;
  let tasks = 0;
  for (const [name, s] of Object.entries(options.services)) {
    if (s.target === "existing") {
      add(name + " · external", 0);
      continue;
    }
    if (s.target === "valkey") {
      add(name + " · Managed cache (ElastiCache)", hours * 0.0128 + 0.4);
      continue;
    }
    if (s.target === "postgres" || s.target === "mysql") {
      if (s.databaseMode === "aurora")
        add(name + " · Scaling database (Aurora, 0.5–2 ACU)", hours * 0.06 + 1.4, hours * 0.24 + 10.4);
      else add(name + " · Fixed database (RDS)", hours * 0.016 + 0.115 * (s.storageGiB ?? 20) + 0.4);
      continue;
    }
    tasks++;
    const hourly =
      awsFargateHourlyUsd(s.cpu ?? 256, s.memory ?? 512) + 0.005;
    if (s.target === "fargate") add(name + " · Always running (Fargate + IPv4)", hourly * hours * (s.replicas ?? 1));
    else {
      const rate = s.schedule?.match(/^rate\((\d+) (minute|hour|day)/);
      const runs =
        s.target === "job"
          ? builds
          : rate
            ? (hours * 60) /
              (Number(rate[1]) * (rate[2] === "minute" ? 1 : rate[2] === "hour" ? 60 : 1440))
            : 30;
      add(name + " · Container run (Fargate, 1–10 min/run)", (hourly * runs) / 60, (hourly * runs) / 6);
    }
  }
  if (awsComposePublic(options)) {
    add("Load balancer · 0–1 LCU", hours * awsLoadBalancerHourlyUsd, hours * 0.0305);
    const requests = usage.requests ?? 100000;
    add(
      "HTTPS and transfer · CloudFront",
      requests * 0.000001 + (usage.transferGB ?? requests * 0.00005) * 0.085,
      requests * 0.000001 + (usage.transferGB ?? requests * 0.0002) * 0.085,
    );
  }
  if (Object.values(options.services).some((s) => s.efs)) add("Shared files · Amazon EFS, 1–50 GiB", 0.3, 15);
  // https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/CodeBuild/current/us-east-1/index.json
  const buildRate =
    usage.buildMinuteUsd ??
    { small: 0.005, medium: 0.01, large: 0.02, xlarge: 0.0798, "2xlarge": 0.2 }[
      usage.buildSize ?? "small"
    ];
  if (usage.minutes !== 0)
    add(
      "Image builds · CodeBuild, Linux x86 · $" + buildRate + "/min",
      builds * (usage.minutes ?? 1) * buildRate,
      builds * (usage.minutes ?? 2) * buildRate,
    );
  add("Service discovery, secrets, logs and images", 0.5 + tasks * 0.4, 0.5 + tasks * 0.4 + 5);
  return {
    items,
    low: items.reduce((n, i) => n + i.low, 0),
    high: items.reduce((n, i) => n + i.high, 0),
    note:
      "Estimated USD for 730 hours at US East (N. Virginia) rates before discounts. " +
      (usage.region && usage.region !== "us-east-1"
        ? usage.buildMinuteUsd != null && usage.minutes !== 0
          ? "CodeBuild uses the selected region’s rate. Other regional rates may vary. "
          : "Regional rates may vary. "
        : "") +
      "Cron assumes 30 runs. External services, retained data, extra I/O and cross-zone traffic are excluded.",
  };
}
