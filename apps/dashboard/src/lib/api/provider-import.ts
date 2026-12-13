import type {
  ProviderControl,
  ProviderImport,
  ProviderInspection,
  ProviderResource,
} from "@repo/core";
import type {
  CloudflareInventory,
  ProviderDiscoveryInput,
  ProviderDiscoveryResult,
  ProviderSelection,
  ProviderReviewInput,
  ProviderImportInput,
  ProviderLinkInput,
  ProviderControlInput,
  ProviderChangeInput,
} from "@repo/contracts";
import { api } from "./client";
import { endpoints } from "./endpoints";

export type InventoryItem = ProviderResource & {
  projectId?: string;
  ownership?: CloudflareInventory["items"][number]["ownership"];
};
const options = { timeout: 120_000 };
export const providerImportApi = {
  discover: (input: ProviderDiscoveryInput, signal?: AbortSignal) =>
    api.post<ProviderDiscoveryResult>(endpoints.providerImport.discover, input, {
      ...options,
      signal,
    }),
  inventory: (input: ProviderSelection) =>
    api.post<InventoryItem[]>(endpoints.providerImport.inventory, input, options),
  review: (input: ProviderReviewInput) =>
    api.post<{ deployment: ProviderInspection; proof?: string }>(
      endpoints.providerImport.review,
      input,
      options,
    ),
  import: (input: ProviderImportInput) =>
    api.post<{ projectId: string }>(endpoints.providerImport.import, input, options),
  controls: (input: ProviderControlInput) =>
    api.post<{ controls: ProviderControl[]; proof: string }>(
      endpoints.providerImport.controls,
      input,
      options,
    ),
  change: (input: ProviderChangeInput) =>
    api.post<ProviderImport>(endpoints.providerImport.change, input, options),
  refresh: (input: ProviderLinkInput) =>
    api.post<ProviderImport>(endpoints.providerImport.refresh, input, options),
  unlink: (input: ProviderLinkInput) =>
    api.post<{ success: true }>(endpoints.providerImport.unlink, input, options),
};
