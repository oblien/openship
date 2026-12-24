import {
  ComputeDestinationPaths,
  ConnectedVmPaths,
  PROVIDER_ATTACHED_SERVERS_PATH,
  PROVIDER_RESOURCES_PATH,
  RELEASE_PRICING_PATH,
  ProviderOperationSchemas,
  type ProviderOperations,
} from "@repo/contracts";
import { createRemoteScopedOperations } from "./resource-client";
import type { HttpClient } from "./http";

export function createRemoteProviderOperations(http: HttpClient): ProviderOperations {
  return createRemoteScopedOperations(http, ProviderOperationSchemas, {
    releasePricing: { method: "GET", path: () => "/system" + RELEASE_PRICING_PATH },
    getConnectedVmPower: {
      method: "POST",
      path: () => "/system" + ConnectedVmPaths.getConnectedVmPower,
    },
    setConnectedVmPower: {
      method: "POST",
      path: () => "/system" + ConnectedVmPaths.setConnectedVmPower,
    },
    estimateComputeDestination: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.estimateComputeDestination,
    },
    listComputeSizes: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.listComputeSizes,
    },
    getComputeMachine: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.getComputeMachine,
    },
    listComputeMachines: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.listComputeMachines,
    },
    listComputeDestinations: {
      method: "GET",
      path: () => "/system" + ComputeDestinationPaths.listComputeDestinations,
    },
    createComputeDestination: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.createComputeDestination,
    },
    setComputePower: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.setComputePower,
    },
    resizeComputeDestination: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.resizeComputeDestination,
    },
    retryComputeDestination: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.retryComputeDestination,
    },
    removeComputeDestination: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.removeComputeDestination,
    },
    publishComputeWorker: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.publishComputeWorker,
    },
    setComputeWorkerDomain: {
      method: "POST",
      path: () => "/system" + ComputeDestinationPaths.setComputeWorkerDomain,
    },
    listProviderResources: { method: "GET", path: () => "/system" + PROVIDER_RESOURCES_PATH },
    listProviderAttachments: {
      method: "GET",
      path: () => "/system" + PROVIDER_ATTACHED_SERVERS_PATH,
    },
  });
}
