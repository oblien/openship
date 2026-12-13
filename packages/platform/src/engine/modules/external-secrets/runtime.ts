import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import {
  AppError,
  grantsSecretStore,
  inlineEmptyDefers,
  isSecretStore,
  type ExternalSecretBinding,
  type ExternalSecretPin,
} from "@repo/core";
import { repos, type Deployment, type EnvVar, type Service } from "@repo/db";
import { findActiveDeployment, findProjectDeployment } from "../../lib/active-deployment";
import { carriesAttachedInfrastructure } from "../deployments/deployment-artifacts";
import type { DeploymentConfigSnapshot } from "../deployments/build.service";
import { readCredentialSecrets } from "../credentials/credential.service";
import { openSecretStore, type ReadSecret, type VersionedValue } from "./provider";

type EnvironmentRow = Pick<EnvVar, "key" | "serviceId" | "externalSecret">;
type Consumer = Pick<Service, "id" | "environment" | "advanced">;

function bindingsFromRows(rows: EnvironmentRow[]): ExternalSecretBinding[] {
  return rows.flatMap((row) =>
    row.externalSecret ? [{ ...row.externalSecret, key: row.key, serviceId: row.serviceId }] : [],
  );
}

export function consumerBindings(rows: EnvironmentRow[], service: Consumer | null) {
  const overrides = new Set(
    service ? rows.filter((row) => row.serviceId === service.id).map((row) => row.key) : [],
  );
  return bindingsFromRows(rows)
    .filter((binding) => {
      if (binding.serviceId !== null) return binding.serviceId === service?.id;
      if (overrides.has(binding.key)) return false;
      const inline =
        service?.environment && Object.hasOwn(service.environment, binding.key)
          ? service.environment[binding.key]
          : undefined;
      const templates = service?.advanced?.environmentTemplateKeys;
      return (
        inline === undefined ||
        templates?.includes(binding.key) ||
        (templates === undefined && inlineEmptyDefers(inline, "linked"))
      );
    })
    .map((binding) => ({ ...binding, consumerId: service?.id ?? null }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export async function grantedConnection(
  org: string,
  project: string,
  environment: string,
  connectionId: string,
) {
  const row = await repos.credential.findById(org, connectionId);
  if (
    !row ||
    !isSecretStore(row.provider) ||
    row.status !== "active" ||
    !grantsSecretStore(row.publicFields.grants ?? "", project, environment)
  )
    throw new AppError(
      "The secret store is unavailable for this project environment.",
      403,
      "SECRET_STORE_UNAVAILABLE",
    );
  return { row, provider: row.provider };
}

/** Private to one operation. Opaque tokens survive Compose interpolation without treating
 * provider-supplied strings as templates or exposing those values to a build or preview. */
export async function resolveExternalSecrets(
  org: string,
  project: string,
  environment: string,
  bindings: readonly (
    (ExternalSecretBinding & { consumerId: string | null }) | ExternalSecretPin
  )[],
) {
  const sessions = new Map<string, ReadSecret>();
  const reads = new Map<string, VersionedValue>();
  const tokens = new Map<string, string>();
  const layers = new Map<string, Record<string, string>>();
  const pins: ExternalSecretPin[] = [];
  for (const binding of bindings) {
    try {
      let read = sessions.get(binding.connectionId);
      if (!read) {
        const { row, provider } = await grantedConnection(
          org,
          project,
          environment,
          binding.connectionId,
        );
        read = await openSecretStore(
          provider,
          row.selector,
          row.publicFields,
          readCredentialSecrets(row),
        );
        sessions.set(binding.connectionId, read);
      }
      const version = "version" in binding ? binding.version : undefined;
      const id = JSON.stringify([binding.connectionId, binding.path, binding.field, version]);
      let value = reads.get(id);
      if (!value) {
        value = await read(binding, version);
        reads.set(id, value);
      }
      if ("identity" in binding && value.identity !== binding.identity)
        throw new Error("Secret replaced.");
      pins.push({ ...binding, version: value.version, identity: value.identity });
      const token = "__OPENSHIP_VAULT_" + randomUUID() + "__";
      tokens.set(token, value.value);
      const layerId = JSON.stringify([binding.consumerId, binding.serviceId]);
      const layer = layers.get(layerId) ?? Object.create(null);
      layer[binding.key] = value.value ? token : "";
      layers.set(layerId, layer);
    } catch {
      // diagnostics-ignore: upstream response content and machine credentials are never diagnostic data.
      throw new AppError(
        `Could not read external secret for "${binding.key}". Check the connection, access grant and secret version.`,
        409,
        "EXTERNAL_SECRET_UNAVAILABLE",
      );
    }
  }
  return {
    pins,
    layer: (consumerId: string | null, scope: string | null) =>
      layers.get(JSON.stringify([consumerId, scope])),
    values: () => [...tokens.values()],
    materialize: (environment: Record<string, string>) =>
      tokens.size
        ? Object.fromEntries(
            Object.entries(environment).map(([key, value]) => [
              key,
              value.replace(
                /__OPENSHIP_VAULT_[0-9a-f-]{36}__/g,
                (token) => tokens.get(token) ?? token,
              ),
            ]),
          )
        : environment,
  };
}

export type RuntimeSecrets = Awaited<ReturnType<typeof resolveExternalSecrets>>;

/** Starting a missing container reuses its active release. A changed link needs a new release. */
export async function activeServiceSecrets(dep: Deployment, service: Consumer) {
  const bindings = consumerBindings(
    await repos.project.listEnvironmentKeys(dep.projectId, dep.environment),
    service,
  );
  const pins = (dep.externalSecretPins ?? []).filter((pin) => pin.consumerId === service.id);
  if (
    bindings.length !== pins.length ||
    bindings.some(
      (binding) =>
        !pins.some(
          (pin) =>
            pin.key === binding.key &&
            pin.serviceId === binding.serviceId &&
            pin.connectionId === binding.connectionId &&
            pin.path === binding.path &&
            pin.field === binding.field,
        ),
    )
  )
    throw new AppError(
      "Redeploy this service to apply its changed secret references.",
      409,
      "SERVICE_ENVIRONMENT_CHANGED",
    );
  return pins.length
    ? resolveExternalSecrets(dep.organizationId, dep.projectId, dep.environment, pins)
    : undefined;
}

export async function deploymentExternalSecrets(
  dep: Deployment,
  multi: boolean,
  targetIds?: readonly string[],
  primaryId?: string,
) {
  const meta = (dep.meta ?? {}) as DeploymentConfigSnapshot;
  const roleSource = meta.roleConfiguration?.sourceDeploymentId;
  const projectRef = { id: dep.projectId, organizationId: dep.organizationId };
  async function releasePins(id: string) {
    const release = await findProjectDeployment(projectRef, id);
    if (!release || release.environment !== dep.environment)
      throw new AppError("The release secret references are unavailable.", 409);
    return release.externalSecretPins ?? [];
  }

  let frozen = dep.externalSecretPins;
  if (!frozen) {
    const source =
      dep.trigger === "rollback" ? meta.rollbackSecretSourceId : meta.retryBuildFromDeploymentId;
    if (source) frozen = await releasePins(source);
    else if (dep.trigger === "rollback") frozen = [];
  }
  // A role-only rollout retains web and existing replicas. New replicas must
  // receive the web release's versions even after a secret has rotated.
  const retainedApp =
    !frozen && roleSource
      ? (await releasePins(roleSource)).filter((pin) => pin.consumerId === (primaryId ?? null))
      : undefined;
  const rows =
    frozen || (retainedApp && !targetIds?.length)
      ? []
      : await repos.project.listEnvironmentKeys(dep.projectId, dep.environment);
  const selected =
    primaryId && carriesAttachedInfrastructure(dep, meta)
      ? new Set([primaryId])
      : dep.forceAll || !targetIds?.length
        ? undefined
        : new Set([...targetIds, ...(primaryId ? [primaryId] : [])]);
  const applies = (consumer: string | null) =>
    !selected || (consumer !== null && selected.has(consumer));
  // Read all source versions before touching any workload. Only selected consumers may contact a vault.
  const consumers =
    multi && rows.some((row) => row.externalSecret)
      ? (await repos.service.listByProject(dep.projectId)).filter(
          (service) => service.enabled && applies(service.id),
        )
      : [null];
  const requested = frozen ?? [
    ...(retainedApp ?? []),
    ...consumers
      .filter((service) => !retainedApp || (service?.id ?? null) !== (primaryId ?? null))
      .flatMap((service) => consumerBindings(rows, service)),
  ];
  const result = await resolveExternalSecrets(
    dep.organizationId,
    dep.projectId,
    dep.environment,
    requested.filter((r) => applies(r.consumerId)),
  );
  if (dep.externalSecretPins) return result;

  let carried: ExternalSecretPin[] = [];
  if (selected) {
    const project = await repos.project.findById(dep.projectId);
    const previous =
      project?.organizationId === dep.organizationId
        ? await findActiveDeployment(project)
        : undefined;
    if (previous?.environment === dep.environment)
      carried = (previous.externalSecretPins ?? []).filter((p) => !applies(p.consumerId));
    else if (meta.retryBuildFromDeploymentId && frozen)
      carried = frozen.filter((p) => !applies(p.consumerId));
  }
  const manifest = [...carried, ...result.pins];
  dep.externalSecretPins = await repos.deployment.pinExternalSecrets(
    dep.id,
    dep.organizationId,
    manifest,
  );
  if (!isDeepStrictEqual(manifest, dep.externalSecretPins))
    return resolveExternalSecrets(
      dep.organizationId,
      dep.projectId,
      dep.environment,
      dep.externalSecretPins.filter((p) => applies(p.consumerId)),
    );
  return result;
}
