import {
  AppError,
  ConflictError,
  grantsSecretStore,
  isSecretStore,
  SYSTEM,
  ValidationError,
} from "@repo/core";
import type { ExternalSecretScope, LinkExternalSecret } from "@repo/contracts";
import { repos } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { authorization } from "../../lib/authorization";
import { encrypt } from "../../lib/encryption";
import { assertResourceInOrg } from "../../lib/resource-access";
import { assertServiceAccess } from "../services/service-access";
import { grantedConnection } from "./runtime";
import { validateSecretLocator } from "./provider";

async function authorizeScope(
  ctx: ExecutionContext,
  projectId: string,
  input: ExternalSecretScope,
  action: "read" | "write",
) {
  if (input.serviceId) {
    await authorization.authorize(ctx, {
      resourceType: "service",
      resourceId: input.serviceId,
      action,
    });
    await assertServiceAccess(ctx, projectId, input.serviceId);
  } else {
    assertResourceInOrg(
      await repos.project.findById(projectId),
      "Project",
      ctx.organizationId,
      projectId,
    );
  }
}

export async function externalSecretOptions(
  ctx: ExecutionContext,
  project: string,
  scope: ExternalSecretScope,
) {
  await authorizeScope(ctx, project, scope, "read");
  const credentials = await repos.credential.listByOrg(ctx.organizationId);
  return {
    stores: credentials
      .filter(
        (c) =>
          isSecretStore(c.provider) &&
          c.status === "active" &&
          grantsSecretStore(c.publicFields.grants ?? "", project, scope.environment),
      )
      .map(({ id, name, provider }) => ({ id, name, provider })),
  };
}

export async function linkExternalSecret(
  ctx: ExecutionContext,
  project: string,
  input: LinkExternalSecret,
) {
  await authorizeScope(ctx, project, input, "write");
  const { key, reference, environment, previousId } = input;
  if (["__proto__", "constructor", "prototype"].includes(key))
    throw new ValidationError("Invalid environment key.");
  if (reference) {
    const { provider } = await grantedConnection(
      ctx.organizationId,
      project,
      environment,
      reference.connectionId,
    );
    validateSecretLocator(provider, reference);
    if (
      !input.serviceId &&
      (await repos.projectConnection.listByTarget(project)).some((c) => c.envKey === key)
    )
      throw new ConflictError(
        "Disconnect the resource that owns this variable before linking a secret store.",
      );
  }
  const serviceId = input.serviceId ?? null;
  await repos.project.mergeEnvVarScopes(
    project,
    environment,
    [
      {
        serviceId,
        deletes: reference ? [] : [key],
        upserts: reference
          ? [{ key, value: encrypt(""), isSecret: true, externalSecret: reference }]
          : [],
      },
    ],
    (snapshot) => {
      if (serviceId && !snapshot.services.some((s) => s.id === serviceId))
        throw new AppError("Service unavailable.", 404);
      const rows = snapshot.vars.filter((row) => row.serviceId === serviceId);
      const current = rows.find((row) => row.key === key);
      if ((current?.id ?? null) !== previousId || (!reference && !current?.externalSecret))
        throw new ConflictError("The variable changed. Reload the environment before saving.");
      if (!current && rows.length >= SYSTEM.ENV_VARS.MAX_PER_PROJECT)
        throw new ValidationError("Environment variable limit reached.");
    },
  );
  return { success: true as const };
}
