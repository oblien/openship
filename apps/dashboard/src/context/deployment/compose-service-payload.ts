import { sortJsonKeys } from "@repo/core";
import { redirectPayloadFields } from "@/lib/public-endpoint-payload";
import type { ComposeServiceInfo } from "./types";
import type { AwsComposeOptions } from "@repo/core";

/** CloudFront owns all aliases on ECS. An OpenShip server hostname left in the
 * source draft must never be sent to the managed release. */
export function serializeAwsComposeService(service: ComposeServiceInfo, options: AwsComposeOptions) {
  const target = options.services[service.name];
  const exposed = target.target === "fargate" && !!target.path;
  const input = serializeComposeService({
    ...service, exposed, exposedPort: exposed ? String(target.port) : undefined,
    domain: undefined, customDomain: undefined, domainType: undefined, publicEndpoints: undefined,
  });
  return {
    ...input,
    publicEndpoints: undefined,
    // ECS opens both published and internal TCP ports for service discovery.
    ports: [...new Set([...service.ports, ...(service.expose ?? [])])],
    commandArgv: service.commandArgv ?? undefined,
  };
}

/** One service wire shape for saving configuration and starting a deployment. */
export function serializeComposeService(service: ComposeServiceInfo) {
  return {
    name: service.name,
    image: service.image,
    build: service.build,
    dockerfile: service.dockerfile,
    buildArgs: service.buildArgs,
    advanced: service.advanced,
    ports: service.ports,
    dependsOn: service.dependsOn,
    environment: service.environment,
    environmentTemplates: service.environmentTemplates,
    volumes: service.volumes,
    command: service.command,
    restart: service.restart,
    exposed: service.exposed,
    exposedPort: service.exposedPort,
    domain: service.domain,
    customDomain: service.customDomain,
    domainType: service.domainType,
    // Multi-route: one entry per public port. Drop the UI-only id/
    // targetPath; the backend mirrors entry[0] → the scalar fields.
    publicEndpoints: service.publicEndpoints?.map((endpoint) => ({
      port: endpoint.port,
      domain: endpoint.domainType === "custom" ? undefined : endpoint.domain,
      customDomain: endpoint.domainType === "custom" ? endpoint.customDomain : undefined,
      domainType: endpoint.domainType,
      ...redirectPayloadFields(endpoint),
    })),
  };
}

type ComposeServicePayload = ReturnType<typeof serializeComposeService>;

type SavedComposeService = { id: string; updatedAt?: string; configuration: string };

export interface SavedComposeServices {
  projectId: string;
  services: ReadonlyMap<string, SavedComposeService>;
}

const serviceConfiguration = (service: ComposeServicePayload) => JSON.stringify(sortJsonKeys(service));

export function snapshotComposeServices(
  projectId: string,
  services: ComposeServiceInfo[],
  persisted: { name: string; id: string; updatedAt?: string }[],
  previous?: SavedComposeServices,
): SavedComposeServices {
  const rows = new Map(persisted.map(row => [row.name, row]));
  const snapshot = new Map<string, SavedComposeService>();
  for (const service of services) {
    const row = rows.get(service.name) ?? previous?.services.get(service.name);
    if (row) snapshot.set(service.name, {
      id: row.id,
      updatedAt: row.updatedAt,
      configuration: serviceConfiguration(serializeComposeService(service)),
    });
  }
  return { projectId, services: snapshot };
}

export function composeServiceSettingsChanges(services: ComposeServiceInfo[], saved: SavedComposeServices) {
  const names = new Set(services.map(service => service.name));
  const changed = services.map(serializeComposeService).filter(service =>
    saved.services.get(service.name)?.configuration !== serviceConfiguration(service),
  );
  const edited = new Set(changed.map(service => service.name));
  const removed: string[] = [];
  const expected: Record<string, string> = {};
  for (const [name, row] of saved.services) {
    if (names.has(name) && !edited.has(name)) continue;
    if (!row.updatedAt) throw new Error("Reload the project before saving its services");
    expected[row.id] = row.updatedAt;
    if (!names.has(name)) removed.push(row.id);
  }
  return { changed, removed, expected };
}
