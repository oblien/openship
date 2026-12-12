import {
  AWS_FARGATE_CPUS,
  awsComposeConfigurationIssue,
  awsComposeRoutingIssue,
  awsFargateMemoryOptions,
  recommendedAwsComposeTarget,
  type AwsComposeOptions,
  type AwsComposeOverride,
} from "@repo/core";
import { firstExposedTcpPort } from "@/utils/compose-ports";
import { usesServiceDeployment, type ComposeServiceInfo, type DeploymentConfig } from "../types";

/** The project id binds the AWS account and region. Service placement is
 * editable up to the first attempt, which can leave infrastructure even on failure. */
export function awsComposePlacementLocked(config: Pick<DeploymentConfig, "projectId" | "savedDraft">) {
  return !!config.projectId && config.savedDraft !== true;
}

export function composePort(service: { ports: string[]; exposedPort?: string | null; expose?: string[] | null }) {
  const published = service.ports.map((port) => port.split(":").pop() ?? "");
  const tcp = firstExposedTcpPort([
    service.exposedPort ?? "",
    ...published,
    ...(service.expose ?? []),
  ]);
  return tcp ? Number(tcp) : undefined;
}

export const privateComposeRoute = {
  path: undefined, port: undefined, healthPath: undefined, hostnames: undefined,
} as const;

/** One default for imported routes, wizard switches and live route edits. */
export function publicComposeRoute(name: string, hasRoot: boolean, port?: number) {
  return { path: hasRoot ? "/" + name : "/", port };
}

export function awsComposeCanRunTask(service: ComposeServiceInfo) {
  return (
    recommendedAwsComposeTarget(service.image) === "fargate" ||
    !!(service.command || service.commandArgv?.length)
  );
}

/** Pick the smallest pair that satisfies both limits. Undefined means the
 * source left sizing open, null means the operator must choose a smaller task. */
export function importedFargateSize(service: ComposeServiceInfo) {
  const { cpuCores = 0, memoryMb = 0 } = service.advanced?.resources ?? {};
  if (!cpuCores && !memoryMb) return;
  for (const cpu of AWS_FARGATE_CPUS) {
    if (cpu / 1024 < cpuCores) continue;
    const memory = awsFargateMemoryOptions(cpu).find((mib) => mib >= memoryMb);
    if (memory !== undefined) return { cpu, memory };
  }
  return null;
}

/** Only explicit public routes in the source become public on AWS. A published
 * Docker port alone might be a database listener or a management interface. */
export function awsComposeDefaults(services: ComposeServiceInfo[]): AwsComposeOptions {
  let root = false;
  const jobs = new Set(
    services.flatMap((service) =>
      Object.entries(service.advanced?.dependsOnConditions ?? {})
        .filter(([, requirement]) => requirement === "service_completed_successfully")
        .map(([dependency]) => dependency),
    ),
  );
  const entries = services.map((service) => {
    const target =
      jobs.has(service.name) && awsComposeCanRunTask(service)
        ? "job"
        : recommendedAwsComposeTarget(service.image);
    const choice: AwsComposeOverride = { target };
    if (target === "fargate" || target === "job") {
      const size = importedFargateSize(service);
      if (size) Object.assign(choice, size);
      if (target === "fargate" && service.exposed) {
        Object.assign(choice, publicComposeRoute(service.name, root, composePort(service)));
        root = true;
      }
      if (service.volumes.length) choice.efs = true;
    }
    return [service.name, choice] as const;
  });
  return { services: Object.fromEntries(entries), confirmed: false };
}

export function updateAwsComposeService(
  config: DeploymentConfig,
  name: string,
  next: AwsComposeOverride,
): Partial<DeploymentConfig> {
  const release = config.awsRelease;
  const plan = release?.compose;
  if (release?.kind !== "compose" || !plan || !Object.hasOwn(plan.services, name)) return {};
  const compose = { confirmed: false, services: { ...plan.services, [name]: next } };
  const changes: Partial<DeploymentConfig> = { awsRelease: { ...release, compose } };
  if (!next.hostnames && config.composeDomainDrafts?.[name]) {
    changes.composeDomainDrafts = { ...config.composeDomainDrafts };
    delete changes.composeDomainDrafts[name];
  }
  return changes;
}

export function publicAwsServices(plan?: AwsComposeOptions) {
  return Object.entries(plan?.services ?? {}).filter(
    ([, service]) => service.target === "fargate" && !!service.path,
  );
}

export function awsComposeDraftIssue(config: DeploymentConfig) {
  return awsComposeConfigIssue(config) ?? (config.awsRelease?.kind === "compose" && config.awsRelease.compose
    ? awsComposeRoutingIssue(config.awsRelease.compose)
    : undefined);
}

export function awsComposeConfigIssue(config: DeploymentConfig) {
  if (config.awsRelease?.kind !== "compose") return;
  const plan = config.awsRelease.compose;
  if (!usesServiceDeployment(config) || !plan || !config.services.length)
    return "Choose a Docker Compose source with at least one service.";
  if (
    config.services.length !== Object.keys(plan.services).length ||
    config.services.some((service) => !Object.hasOwn(plan.services, service.name))
  )
    return "The services in this source differ from the saved AWS configuration. Choose a matching source or create a new project.";
  for (const service of config.services) {
    const choice = plan.services[service.name];
    if (service.exposed && service.publicEndpoints?.some((route) => route.protectionDraft))
      return `Remove the staged password for ${service.name} on the server destination or deploy on a server to keep its protection.`;
    if (service.advanced?.build || service.advanced?.files?.length)
      return `${service.name} requires inline build files or generated mounts. Choose a server or use a prebuilt image without file mounts.`;
    if (service.build && (config.localPath || config.uploadSessionId || config.isApp))
      return `Connect a Git repository to build ${service.name} on AWS, or use a prebuilt image.`;
    if (service.volumes.some((volume) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*:\//.test(volume)))
      return `${service.name} uses a bind mount or anonymous volume. Use a named volume with shared file storage or deploy on a server.`;
    for (const dependency of service.dependsOn) {
      const target = plan.services[dependency]?.target;
      if (target === "schedule")
        return `${service.name} depends on ${dependency}. Scheduled tasks cannot be startup dependencies.`;
      if (
        service.advanced?.dependsOnConditions?.[dependency] === "service_completed_successfully" &&
        target !== "job"
      )
        return `Choose “Run on deploy” for ${dependency} so ${service.name} can wait for it to complete.`;
    }
    if (choice.target !== "fargate" && choice.target !== "job" && choice.target !== "schedule")
      continue;
    if (
      (choice.cpu === undefined || choice.memory === undefined) &&
      importedFargateSize(service) === null
    )
      return `${service.name} exceeds the available Fargate sizes. Choose a smaller CPU and memory allocation or deploy on a server.`;
    if (service.volumes.length && !choice.efs)
      return `Enable shared file storage (Amazon EFS) for ${service.name} to retain its named volumes.`;
  }
  return awsComposeConfigurationIssue(plan);
}

export function hasTaskEnvironment(choice: AwsComposeOverride) {
  return choice.target === "fargate" || choice.target === "schedule" || choice.target === "job";
}
