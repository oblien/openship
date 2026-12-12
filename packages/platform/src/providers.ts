import { ProviderOperationSchemas } from "@repo/contracts";
import type { Authorization } from "./authorization";
import {
  createScopedOperations,
  type PlatformScopedOperations,
  type ScopedServices,
} from "./resource-operations";

export type ProviderDependencies = ScopedServices<typeof ProviderOperationSchemas>;
export type PlatformProviderOperations = PlatformScopedOperations<typeof ProviderOperationSchemas>;

export function createProviderOperations(
  authorization: Authorization,
  deps?: ProviderDependencies,
): PlatformProviderOperations {
  const { listProviderResources, releasePricing, ...compute } = ProviderOperationSchemas;
  return Object.freeze({
    ...createScopedOperations({ releasePricing }, authorization, "project", deps && { releasePricing: deps.releasePricing }),
    ...createScopedOperations<typeof compute>(compute, authorization, "server", deps),
    ...createScopedOperations(
      { listProviderResources },
      authorization,
      "settings",
      deps && { listProviderResources: deps.listProviderResources },
    ),
  });
}
