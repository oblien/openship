import type { EcsInspection } from "../../provider-import";
import { validateImageReference } from "../../project-source";
import {
  awsComposeConfigurationIssue,
  awsFargateMemoryOptions,
  recommendedAwsComposeTarget,
  type AwsComposeOptions,
} from "./compose";

// The draft is an independent private deployment. Reusing AWS identifiers as
// owned infrastructure here would also give teardown authority over them.
export function ecsComposeDraft(
  inspection: EcsInspection,
  containers: ReadonlyMap<string, string> = new Map(),
) {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const service of inspection.services) {
    const base =
      service.name
        .toLowerCase()
        .replace(/^[^a-z0-9]+/, "")
        .slice(0, 63) || "app";
    let name = base;
    for (let n = 2; used.has(name) || name in Object.prototype; n++) {
      const suffix = "-" + n;
      name = base.slice(0, 63 - suffix.length) + suffix;
    }
    names.set(service.name, name);
    used.add(name);
  }
  const compose: AwsComposeOptions = { confirmed: false, services: {} };
  const issues: string[] = [];
  const adjustments: string[] = [];
  const services = inspection.services.map((service) => {
    const name = names.get(service.name)!;
    // Sidecars share the ECS task lifecycle. Never reinterpret them as
    // independent Compose apps or guess which one receives traffic.
    const container =
      service.containers.length === 1
        ? service.containers[0]
        : service.containers.find((c) => c.name === containers.get(service.name));
    const image = container?.image;
    if (!image || validateImageReference(image) || recommendedAwsComposeTarget(image) !== "fargate")
      issues.push(service.name);
    const ports =
      container?.ports.flatMap((port) =>
        /^[1-9]\d{0,4}\/tcp$/.test(port) && Number(port.split("/")[0]) <= 65535
          ? [port.split("/")[0]!]
          : [],
      ) ?? [];
    const variables =
      container?.variables.filter(
        (key) => /^[a-z_][a-z0-9_]*$/i.test(key) && !(key in Object.prototype),
      ) ?? [];
    const sizeKnown =
      service.cpu &&
      service.memory &&
      awsFargateMemoryOptions(service.cpu).includes(service.memory);
    const replicas = Math.min(20, Math.max(1, service.desired));
    if (
      service.containers.length > 1 ||
      !sizeKnown ||
      replicas !== service.desired ||
      name !== service.name ||
      container?.customStartup ||
      container?.storage ||
      ports.length !== container?.ports.length ||
      variables.length !== container?.variables.length
    )
      adjustments.push(service.name);
    compose.services[name] = {
      target: "fargate",
      cpu: sizeKnown ? service.cpu : 256,
      memory: sizeKnown ? service.memory : 512,
      replicas,
    };
    return {
      name,
      image,
      ports,
      exposed: false,
      environment: Object.fromEntries(
        variables.map((key) => [key, "${" + key + ":?Provide " + key + " before deploying}"]),
      ),
      advanced: { environmentTemplateKeys: variables },
      dependsOn: service.dependsOn.flatMap((dep) => (names.has(dep) ? [names.get(dep)!] : [])),
    };
  });
  // Service Connect communication may be bidirectional. Compose depends_on
  // describes startup order, so a cycle must be resolved before deployment.
  const active = new Set<string>(),
    done = new Set<string>();
  function visit(name: string): boolean {
    if (active.has(name)) return false;
    if (done.has(name)) return true;
    active.add(name);
    const row = services.find((s) => s.name === name);
    const ok = !!row && row.dependsOn.every(visit);
    active.delete(name);
    done.add(name);
    return ok;
  }
  if (!services.every((s) => visit(s.name))) {
    for (const service of services) service.dependsOn = [];
    adjustments.push(...inspection.services.map((s) => s.name));
  }
  return {
    compose,
    services,
    issues,
    adjustments: [...new Set(adjustments)],
    configurationIssue: awsComposeConfigurationIssue(compose),
  };
}
