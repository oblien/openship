import { CLOUDFLARE_REVOCATION_CONFIRMED } from "@repo/contracts";
import { cloudCredentialSetup, resolveCloudAccount } from "./cloud-account";
import { canLinkGlab, connectGlab } from "../gitlab/cli";
import {
  AppError,
  CREDENTIAL_PROVIDERS,
  getCredentialProvider,
  splitCredentialValues,
  supportsConnectionOAuth,
} from "@repo/core";
import type { CredentialDependencies } from "../../../credentials";
import { audit, operationAuditContext } from "../../lib/audit-emitter";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { hasVerifier } from "./verify";
import * as service from "./credential.service";

import {
  beginConnectionAuthorization,
  completeConnectionAuthorization,
  connectionAuthorizationAvailable,
  cloudflareOAuthMode,
} from "./connection-authorization";

function auditedWorkerAccess(credential: service.SanitizedCredential) {
  const { workerAccess, accountId } = credential.publicFields;
  return credential.provider === "cloudflare" && workerAccess ? { workerAccess, accountId } : {};
}

/** Retained verification/encryption plus transport-independent audit and membership policy. */
export const credentialDependencies: CredentialDependencies = {
  requireAdmin: requireOrganizationAdmin,
  collection: {
    async listProviders(ctx) {
      const hostCli = await canLinkGlab(ctx);
      return CREDENTIAL_PROVIDERS.filter((provider) => hasVerifier(provider.id)).map(
        (provider) => ({
          ...cloudCredentialSetup(provider, ctx.organizationId),
          ...(supportsConnectionOAuth(provider.id) && {
            authorization: {
              available: connectionAuthorizationAvailable(provider.id),
              ...(provider.id === "cloudflare" && {
                workerAccess: cloudflareOAuthMode(),
                desktopAvailable: connectionAuthorizationAvailable(provider.id, true),
              }),
              ...(provider.id === "gitlab" && hostCli && { hostCli: true }),
            },
          }),
        }),
      );
    },
    async connectCli(ctx, { name }) {
      const credential = await connectGlab(ctx, name);
      audit.recordAsync(operationAuditContext(ctx), {
        eventType: "credential.created", resourceType: "credential", resourceId: credential.id,
        after: { provider: credential.provider, name: credential.name, authorization: "host-cli" },
      });
      return credential;
    },
    list: (ctx ) => service.listCredentials(ctx.organizationId),
    authorize: beginConnectionAuthorization,
    async completeAuthorization(ctx, input) {
      const credential = await completeConnectionAuthorization(ctx, input);
      audit.recordAsync(operationAuditContext(ctx), {
        eventType: "credential.created",
        resourceType: "credential",
        resourceId: credential.id,
        after: {
          provider: credential.provider,
          name: credential.name,
          authorization: "oauth",
          ...auditedWorkerAccess(credential),
        },
      });
      return credential;
    },
    async create(ctx, input) {
      const credential = await service.createCredential(ctx.organizationId, input);
      audit.recordAsync(operationAuditContext(ctx), { eventType: "credential.created", resourceType: "credential", resourceId: credential.id,
        after: { provider: credential.provider, name: credential.name, selector: credential.selector } });
      return credential;
    },
  },
  resources: {
    async workerPreview(ctx, id, input) {
      const { previewWorker } = await import("../compute/cloudflare/preview");
      return previewWorker(ctx, id, input);
    },
    async cloudflareInventory(ctx, id, input) {
      const { readCloudflareInventory } = await import("./cloudflare/inventory");
      return readCloudflareInventory(ctx.organizationId, id, input);
    },
    async workerReview(ctx, id, input) {
      const { capabilities } = await resolveCloudAccount(ctx.organizationId, id);
      if (capabilities.provider !== "cloudflare")
        throw new AppError("Select a Cloudflare account.", 400);
      return capabilities.workerReview(
        input.name,
        input.projectId ? { projectId: input.projectId, credentialId: id } : undefined,
      );
    },
    async workerStorage(ctx, id, input) {
      const { capabilities } = await resolveCloudAccount(ctx.organizationId, id);
      if (capabilities.provider !== "cloudflare")
        throw new AppError("Select a Cloudflare Workers credential.", 400);
      const rows = await capabilities.workerStorage(input);
      if (input.action === "create")
        audit.recordAsync(operationAuditContext(ctx), {
          eventType: "credential.worker_storage_created",
          resourceType: "credential",
          resourceId: id,
          after: { kind: input.kind, name: input.name, storageId: rows[0].id },
        });
      return rows;
    },
    get: (ctx, id) => service.getCredential(ctx.organizationId, id),
    async update(ctx, id, input) {
      const before = await service.getCredential(ctx.organizationId, id);
      const credential = await service.updateCredential(ctx.organizationId, id, input);
      const provider = getCredentialProvider(before.provider);
      const secretRotated = !!input.useControllerIdentity ||
        (!!provider && Object.keys(splitCredentialValues(provider, input.values ?? {}).secrets).length > 0);
      audit.recordAsync(operationAuditContext(ctx), { eventType: "credential.updated", resourceType: "credential", resourceId: id,
        before: { name: before.name, selector: before.selector },
        after: {
          name: credential.name,
          selector: credential.selector,
          secretRotated,
          ...auditedWorkerAccess(credential),
        },
      });
      return credential;
    },
    async remove(ctx, id, input = {}) {
      const before = await service.getCredential(ctx.organizationId, id);
      const revokedInCloudflare = input.revokedInCloudflare === CLOUDFLARE_REVOCATION_CONFIRMED;
      await service.deleteCredential(ctx.organizationId, id, revokedInCloudflare);
      audit.recordAsync(operationAuditContext(ctx), {
        eventType: "credential.deleted",
        resourceType: "credential",
        resourceId: id,
        before: {
          provider: before.provider,
          name: before.name,
          selector: before.selector,
          ...(revokedInCloudflare && { revokedInCloudflare }),
        },
      });
      return { success: true };
    },
    async verify(ctx, id) {
      const credential = await service.verifyCredential(ctx.organizationId, id);
      audit.recordAsync(operationAuditContext(ctx), { eventType: "credential.verified", resourceType: "credential", resourceId: id,
        after: { provider: credential.provider, name: credential.name, status: credential.status } });
      return credential;
    },
  },
};
