import { sortJsonKeys } from "@repo/core";
import { redirectPayloadFields } from "@/lib/public-endpoint-payload";
import type { ComposeServiceInfo } from "./types";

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

export interface SavedComposeServices {
  projectId: string;
  services: ReadonlyMap<string, { id?: string; configuration: string }>;
}

const serviceConfiguration = (service: ComposeServicePayload) => JSON.stringify(sortJsonKeys(service));

export function snapshotComposeServices(projectId: string, services: ComposeServiceInfo[]): SavedComposeServices {
  return {
    projectId,
    services: new Map(services.map((service) => [service.name, {
      id: service.serviceId,
      configuration: serviceConfiguration(serializeComposeService(service)),
    }])),
  };
}

export function composeServiceSettingsChanges(services: ComposeServiceInfo[], saved: SavedComposeServices) {
  const names = new Set(services.map((service) => service.name));
  const changed = services.map(serializeComposeService).filter((service) =>
    saved.services.get(service.name)?.configuration !== serviceConfiguration(service),
  );
  const removed = [...saved.services].flatMap(([name, service]) =>
    !names.has(name) && service.id ? [service.id] : [],
  );
  return { changed, removed };
}
