import type { ComputeDestinationOperations } from "./compute/destinations";

// Static suffixes shared by the HTTP router, SDK, dashboard and offline docs.
// Project paths follow the project ID. System paths follow the system mount.
export const ProjectHostingPaths = {
  routes: "/hosting/routes",
  topology: "/topology/delivery",
  domains: "/hosting/domains",
  primary: "/hosting/domains/primary",
  detach: "/hosting/domains/detach",
  verify: "/hosting/domains/verify",
  dns: "/hosting/domains/dns",
} as const;

export const PROVIDER_ATTACHED_SERVERS_PATH = "/provider-resources/attached-servers";

export const PROVIDER_RESOURCES_PATH = "/provider-resources";
export const ConnectedVmPaths = {
  getConnectedVmPower: "/provider-resources/vm/power-state",
  setConnectedVmPower: "/provider-resources/vm/power",
} as const;
export const RELEASE_PRICING_PATH = "/provider-resources/release-pricing";

export const ComputeDestinationPaths = {
  estimateComputeDestination: "/compute-destinations/estimate",
  listComputeSizes: "/compute-destinations/sizes",
  getComputeMachine: "/compute-destinations/machine",
  listComputeMachines: "/compute-destinations/machines",
  listComputeDestinations: "/compute-destinations",
  createComputeDestination: "/compute-destinations",
  setComputePower: "/compute-destinations/power",
  resizeComputeDestination: "/compute-destinations/resize",
  retryComputeDestination: "/compute-destinations/retry",
  removeComputeDestination: "/compute-destinations/remove",
  publishComputeWorker: "/compute-destinations/worker/publish",
  setComputeWorkerDomain: "/compute-destinations/worker/domain",
} as const satisfies Record<keyof typeof ComputeDestinationOperations, string>;
