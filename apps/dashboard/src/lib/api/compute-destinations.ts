import {
  ComputeDestinationOperations,
  ComputeDestinationPaths,
  ConnectedVmPaths,
  PROVIDER_ATTACHED_SERVERS_PATH,
  PROVIDER_RESOURCES_PATH,
  RELEASE_PRICING_PATH,
  ProviderOperationSchemas,
  isResourceOutput,
  type ComputeDestinationSummary,
  type ProviderOperations,
} from "@repo/contracts";
import { api, ApiError } from "./client";

const endpoint = (name: keyof typeof ComputeDestinationPaths) =>
  "system" + ComputeDestinationPaths[name];
export async function getReleasePricing(filter: Parameters<ProviderOperations["releasePricing"]>[0]) {
  const data = await api.get<unknown>("system" + RELEASE_PRICING_PATH + queryString(filter));
  if (!isResourceOutput(ProviderOperationSchemas.releasePricing, data))
    throw new ApiError(502, "Invalid release estimate.", null);
  return data;
}
export async function listProviderResources(filter: Parameters<ProviderOperations["listProviderResources"]>[0]) {
  const data = await api.get<unknown>("system" + PROVIDER_RESOURCES_PATH + queryString(filter));
  if (!isResourceOutput(ProviderOperationSchemas.listProviderResources, data))
    throw new ApiError(502, "Invalid provider inventory.", null);
  return data;
}

export async function listProviderAttachments(
  filter: Parameters<ProviderOperations["listProviderAttachments"]>[0] = {},
) {
  const data = await api.get<unknown>(
    "system" + PROVIDER_ATTACHED_SERVERS_PATH + queryString(filter),
  );
  if (!isResourceOutput(ProviderOperationSchemas.listProviderAttachments, data))
    throw new ApiError(502, "Invalid provider attachment list.", null);
  return data;
}
function queryString(fields: Record<string, string | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value) query.set(key, value);
  return query.size ? "?" + query : "";
}

export async function listComputeDestinations(
  filter: NonNullable<Parameters<ProviderOperations["listComputeDestinations"]>[0]> = {},
) {
  const data = await api.get<unknown>(endpoint("listComputeDestinations") + queryString(filter));
  if (!isResourceOutput(ComputeDestinationOperations.listComputeDestinations, data))
    throw new ApiError(502, "Invalid compute destination list.", null);
  return data;
}
export async function getComputeMachine(destinationId: string) {
  const data = await api.post<unknown>(endpoint("getComputeMachine"), { destinationId });
  if (!isResourceOutput(ComputeDestinationOperations.getComputeMachine, data))
    throw new ApiError(502, "Invalid VM details.", null);
  return data;
}

export async function listComputeMachines(
  input: Parameters<ProviderOperations["listComputeMachines"]>[0],
) {
  const data = await api.post<unknown>(endpoint("listComputeMachines"), input);
  if (!isResourceOutput(ComputeDestinationOperations.listComputeMachines, data))
    throw new ApiError(502, "Invalid compute machine inventory.", null);
  return data;
}
export async function listComputeSizes(
  input: Parameters<ProviderOperations["listComputeSizes"]>[0],
) {
  const data = await api.post<unknown>(endpoint("listComputeSizes"), input, { timeout: 60_000 });
  if (!isResourceOutput(ComputeDestinationOperations.listComputeSizes, data))
    throw new ApiError(502, "Invalid compute size catalog.", null);
  return data;
}
export async function estimateComputeDestination(
  input: Parameters<ProviderOperations["estimateComputeDestination"]>[0],
) {
  const data = await api.post<unknown>(endpoint("estimateComputeDestination"), input, {
    timeout: 25_000,
  });
  if (!isResourceOutput(ComputeDestinationOperations.estimateComputeDestination, data))
    throw new ApiError(502, "Invalid compute price estimate.", null);
  return data;
}
type Mutation = Exclude<
  keyof typeof ComputeDestinationPaths,
  | "listComputeDestinations"
  | "getComputeMachine"
  | "listComputeMachines"
  | "listComputeSizes"
  | "estimateComputeDestination"
>;
export async function changeComputeDestination<T extends Mutation>(
  name: T,
  input: Parameters<ProviderOperations[T]>[0],
) {
  const data = await api.post<unknown>(endpoint(name), input);
  if (!isResourceOutput(ComputeDestinationOperations[name], data))
    throw new ApiError(502, "Invalid compute destination.", null);
  return data as ComputeDestinationSummary;
}

export async function connectedVmPower<T extends keyof typeof ConnectedVmPaths>(
  name: T,
  input: Parameters<ProviderOperations[T]>[0],
) {
  const data = await api.post<unknown>("system" + ConnectedVmPaths[name], input);
  if (!isResourceOutput(ProviderOperationSchemas[name], data))
    throw new ApiError(502, "Invalid VM power response.", null);
  return data;
}
