import { CredentialCollectionSchemas, CredentialResourceSchemas } from "@repo/contracts";
import type { Authorization } from "./authorization";
import type { ExecutionContext } from "./context";
import {
  createScopedOperations,
  createResourceOperations,
  type ScopedServices,
  type ResourceServices,
  type PlatformScopedOperations,
  type PlatformResourceOperations,
} from "./resource-operations";

export interface CredentialDependencies {
  collection: ScopedServices<typeof CredentialCollectionSchemas>;
  resources: ResourceServices<typeof CredentialResourceSchemas>;
  requireAdmin(ctx: ExecutionContext): Promise<void>;
}
export type PlatformCredentialOperations = PlatformScopedOperations<
  typeof CredentialCollectionSchemas
> &
  PlatformResourceOperations<typeof CredentialResourceSchemas>;
export function createCredentialOperations(
  authorization: Authorization,
  deps?: CredentialDependencies,
): PlatformCredentialOperations {
  return Object.freeze({
    ...createScopedOperations(
      CredentialCollectionSchemas,
      authorization,
      "settings",
      deps && {
        ...deps.collection,
        async create(ctx, input) {
          await deps.requireAdmin(ctx);
          return deps.collection.create(ctx, input);
        },
        async connectCli(ctx, input) {
          await deps.requireAdmin(ctx);
          return deps.collection.connectCli(ctx, input);
        },
        async authorize(ctx, input) {
          await deps.requireAdmin(ctx);
          return deps.collection.authorize(ctx, input);
        },
        async completeAuthorization(ctx, input) {
          await deps.requireAdmin(ctx);
          return deps.collection.completeAuthorization(ctx, input);
        },
      },
    ),
    // IDs identify credentials within the org; settings permission is still the wildcard.
    ...createResourceOperations(
      CredentialResourceSchemas,
      authorization,
      "settings",
      deps && {
        ...deps.resources,
        async workerPreview(ctx, id, input) {
          await deps.requireAdmin(ctx);
          return deps.resources.workerPreview(ctx, id, input);
        },
        async cloudflareInventory(ctx, id, input) {
          await deps.requireAdmin(ctx);
          return deps.resources.cloudflareInventory(ctx, id, input);
        },
        async workerReview(ctx, id, input) {
          await deps.requireAdmin(ctx);
          return deps.resources.workerReview(ctx, id, input);
        },
        async workerStorage(ctx, id, input) {
          await deps.requireAdmin(ctx);
          return deps.resources.workerStorage(ctx, id, input);
        },
        async update(ctx, id, input) {
          await deps.requireAdmin(ctx);
          return deps.resources.update(ctx, id, input);
        },
        async remove(ctx, id, input) {
          await deps.requireAdmin(ctx);
          return deps.resources.remove(ctx, id, input);
        },
        async verify(ctx, id) {
          await deps.requireAdmin(ctx);
          return deps.resources.verify(ctx, id);
        },
      },
      "organization",
    ),
  });
}
