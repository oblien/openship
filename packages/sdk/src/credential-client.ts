import {
  CredentialCollectionSchemas,
  CredentialResourceSchemas,
  type CredentialOperations,
} from "@repo/contracts";
import type { HttpClient } from "./http";
import { createRemoteResourceOperations, createRemoteScopedOperations } from "./resource-client";

export function createRemoteCredentialOperations(http: HttpClient): CredentialOperations {
  const path = (id: string) => `/credentials/${encodeURIComponent(id)}`;
  return Object.freeze({
    ...createRemoteScopedOperations(http, CredentialCollectionSchemas, {
      listProviders: { method: "GET", path: () => "/credentials/providers", envelope: "data" },
      list: { method: "GET", path: () => "/credentials", envelope: "data" },
      create: { method: "POST", path: () => "/credentials", envelope: "data" },
      connectCli: { method: "POST", path: () => "/credentials/cli", envelope: "data" },
      authorize: {
        method: "POST",
        path: () => "/credentials/authorization",
        redactInvalidResponse: true,
      },
      completeAuthorization: {
        method: "POST",
        path: () => "/credentials/authorization/complete",
        envelope: "data",
        redactInvalidResponse: true,
      },
    }),
    ...createRemoteResourceOperations(http, CredentialResourceSchemas, {
      get: { method: "GET", path, envelope: "data" },
      workerPreview: {
        method: "POST",
        path: (id) => path(id) + "/worker-preview",
        envelope: "data",
      },
      cloudflareInventory: {
        method: "POST",
        path: (id) => path(id) + "/cloudflare-inventory",
        envelope: "data",
      },
      workerReview: { method: "POST", path: (id) => path(id) + "/worker-review", envelope: "data" },
      workerStorage: {
        method: "POST",
        path: (id) => path(id) + "/worker-storage",
        envelope: "data",
      },
      update: { method: "PATCH", path, envelope: "data" },
      remove: { method: "DELETE", path, inputLocation: "query" },
      verify: { method: "POST", path: (id) => path(id) + "/verify", envelope: "data" },
    }),
  });
}
