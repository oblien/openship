import type { Domain, Project, Service, ServiceDeployment } from "@repo/db";

import { resolveServicePort } from "../../../lib/deployable-service";
import { pickProjectPortOwner } from "../../../lib/project-service-upstream";
import { buildProjectRouteDomains, buildServiceRouteDomains } from "../../../lib/routing-domains";
import { planCompositeRoute, resolveDomainFanoutRoutes } from "./composite-route";

export type ComposeRoutePortDemands = Map<string, Set<number>>;

/**
 * Every container port a self-hosted vhost can dial during a services deploy.
 *
 * Service domains are only one source. Project-level domains may target an
 * unexposed service, while the vercel-style composite and migration fan-out
 * vhosts can reach services which own no hostname of their own. Allocation must
 * see the union before Docker starts; discovering one of these routes afterwards
 * leaves a vhost pointing at an unclaimed port that can later be recycled.
 */
export function collectComposeRoutePortDemands(opts: {
  project: Project;
  services: Service[];
  domainRows: Domain[];
  previousRows?: ServiceDeployment[];
  runtimeName: string;
  usesManagedRouting: boolean;
}): ComposeRoutePortDemands {
  const {
    project,
    services,
    domainRows,
    previousRows = [],
    runtimeName,
    usesManagedRouting,
  } = opts;
  const demands: ComposeRoutePortDemands = new Map();
  const add = (serviceId: string, containerPort: number | null | undefined) => {
    if (
      containerPort == null ||
      !Number.isSafeInteger(containerPort) ||
      containerPort < 1 ||
      containerPort > 65_535
    ) {
      return;
    }
    const ports = demands.get(serviceId) ?? new Set<number>();
    ports.add(containerPort);
    demands.set(serviceId, ports);
  };

  const domainByHostname = new Map(domainRows.map((row) => [row.hostname.toLowerCase(), row]));
  // Handing off the vhost must not unpublish the port the operator forwards to.
  const context = { project, runtimeName, usesManagedRouting, domainByHostname, includeOperatorManaged: true };
  for (const service of services) {
    for (const route of buildServiceRouteDomains({
      ...context, service,
    })) {
      add(service.id, route.targetPort);
    }
  }

  const previousByService = new Map(previousRows.map((row) => [row.serviceId, row]));
  const projectRoutes = buildProjectRouteDomains({
    ...context, projectDomains: domainRows,
  });
  for (const route of projectRoutes) {
    if (route.targetPort == null) continue;
    const owner = pickProjectPortOwner({
      port: route.targetPort,
      services,
      rowByService: previousByService,
      includeUnstarted: true,
      domainRows,
    });
    if (owner) add(owner.serviceId, owner.containerPort);
  }

  // A composite's backend is always proxied even though the static frontend is
  // served from disk. The persisted fan-out is explicit routing configuration:
  // root and path services are route demands independently of `service.exposed`.
  const composite = planCompositeRoute(services, {
    rewrites: project.routingConfig?.rewrites,
  });
  const frontend = composite && services.find(service => service.id === composite.frontendServiceId);
  const hasCompositeHostname = frontend && (projectRoutes.length > 0 || buildServiceRouteDomains({
    ...context, service: frontend,
  }).length > 0);
  if (composite && hasCompositeHostname) {
    const backend = services.find((service) => service.id === composite.backendServiceId);
    if (backend) add(backend.id, resolveServicePort(backend, project.port));
  }
  for (const route of resolveDomainFanoutRoutes({ routes: project.compositeRoutes, services, domainByHostname, includeOperatorManaged: true })) {
    for (const { serviceId, port } of [
      { serviceId: route.rootServiceId, port: route.rootPort },
      ...route.locations,
    ]) {
      const service = services.find((candidate) => candidate.id === serviceId);
      if (service) add(service.id, port ?? resolveServicePort(service, project.port));
    }
  }

  return demands;
}
