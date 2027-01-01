import { workerInventoryOwner } from "../compute/cloudflare/ownership";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  AppError,
  providerImportRegions,
  isProviderProjectKind,
  providerProject,
  mapConcurrent,
  maxRelatedResources,
  resourceRefKey,
  providerImportOptions,
  type ResourceRef,
  type ProviderImportKind,
  ecsSelection,
  ecsComposeDraft,
  supportsAwsBuildMachine,
  supportsProviderControls,
  validReplicaChange,
  type AwsReleaseDestination,
  ConflictError,
  NotFoundError,
  ValidationError,
  providerImportKinds,
  slugifyProjectName,
  type ProviderImport,
} from "@repo/core";
import type {
  ProviderImportInput,
  ProviderDiscoveryInput,
  ProviderDiscoveryResult,
  ProviderChangeInput,
  ProviderControlInput,
  ProviderLinkInput,
  ProviderReviewInput,
  ProviderSelection,
} from "@repo/contracts";
import { repos } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";
import { authorization } from "../../lib/authorization";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { resolveCloudAccount } from "../credentials/cloud-account";

async function authorize(ctx: ExecutionContext) {
  await requireOrganizationAdmin(ctx);
  // Collection imports reveal an account's inventory. Individual project grants
  // must never allow a token to discover other deployments.
  await authorization.authorize(ctx, { resourceType: "project", resourceId: "*", action: "admin" });
}

function validateSelection(input: ProviderSelection) {
  const { provider, kind } = input;
  if (
    !Object.hasOwn(providerImportKinds, provider) ||
    !Object.hasOwn(providerImportKinds[provider], kind)
  )
    throw new ValidationError("Choose a supported deployment type for this account.");
  const regions = providerImportRegions(kind);
  const region = regions.length ? input.region : undefined;
  if (regions.length && !regions.some((r) => r.id === region))
    throw new ValidationError("Select a supported region for this deployment.");
  return region;
}

async function resolveImport(
  ctx: ExecutionContext,
  input: ProviderDiscoveryInput,
  region?: string,
) {
  const { provider } = input;
  const { capabilities, record } = await resolveCloudAccount(
    ctx.organizationId,
    input.connectionId,
    region,
  );
  if (capabilities.provider !== provider || !("imports" in capabilities))
    throw new ValidationError("Select a matching connection.");
  return { api: capabilities.imports(), record };
}

function identityOf(
  provider: string,
  account: string,
  region: string | undefined,
  kind: ProviderImportKind,
  id: string,
) {
  return createHash("sha256")
    .update(JSON.stringify([provider, account, region, kind, id]))
    .digest("hex");
}

async function connection(ctx: ExecutionContext, input: ProviderSelection) {
  await authorize(ctx);
  const region = validateSelection(input);
  const { api, record } = await resolveImport(ctx, input, region);
  const identity = (id: string) => identityOf(input.provider, api.account, region, input.kind, id);
  return { api, record, region, identity };
}

// Provider exceptions and SQL parameter lists are never safe UI messages.
async function read<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ConflictError)
      throw new ConflictError("The deployment changed. Refresh the project and review it again.");
    const denied =
      (error instanceof Error && /AccessDenied|Unauthorized|Forbidden/.test(error.name)) ||
      (typeof error === "object" &&
        error &&
        "providerStatus" in error &&
        [401, 403].includes(Number(error.providerStatus)));
    throw new AppError(
      denied
        ? "This connection lacks read access. Check the account and provider permissions."
        : "Could not read the deployment. Check the connection and region, then try again.",
      denied ? 403 : 502,
      "PROVIDER_IMPORT_FAILED",
    );
  }
}

// Stateless pages may run on any API replica. Each one rechecks authorization
// and binds the scope to the user, workspace and exact connection revision.
export async function discoverProvider(
  ctx: ExecutionContext,
  input: ProviderDiscoveryInput,
): Promise<ProviderDiscoveryResult> {
  await authorize(ctx);
  const { api, record } = await resolveImport(ctx, input);
  const { provider, page } = input;
  const driver = api.discovery;
  if (!providerImportOptions[provider].discovery || !driver)
    throw new ValidationError("This connection does not support account discovery.");
  const sign = (purpose: string, expires: number) =>
    createHmac("sha256", env.BETTER_AUTH_SECRET)
      .update(
        JSON.stringify([
          "discover-v1",
          ctx.organizationId,
          ctx.userId,
          provider,
          record.id,
          record.updatedAt,
          api.account,
          expires,
          purpose,
        ]),
      )
      .digest("hex");
  if (!page) {
    const plan = await read(() => driver.plan());
    const expires = Date.now() + 30 * 60_000;
    return {
      resources: [],
      issues: plan.issues,
      pages: plan.scopes.map((scope) => ({
        scope,
        ticket: expires + "." + sign("scope:" + scope, expires),
      })),
    };
  }
  const { scope, ticket } = page;
  const expires = Number(ticket.slice(0, 13));
  if (
    !/^\d{13}\.[a-f0-9]{64}$/.test(ticket) ||
    expires <= Date.now() ||
    !timingSafeEqual(Buffer.from(ticket.slice(14)), Buffer.from(sign("scope:" + scope, expires)))
  )
    throw new ConflictError("This discovery plan changed or expired. Scan the account again.");
  const result = await read(() => driver.scan(scope, sign("references", expires)));
  const ids = result.resources.map((item) =>
    identityOf(provider, api.account, item.region, item.kind, item.id),
  );
  const links = await repos.project.discoveryLinks(ctx.organizationId, [...new Set(ids)]);
  const byId = new Map<string, string>();
  for (const link of links) {
    if (!link.services.length) byId.set(link.identity, link.id);
    for (const name of link.services) byId.set(link.identity + "/" + name, link.id);
  }
  result.resources.forEach((item, i) => {
    const id = ids[i]!;
    item.projectId = (item.service && byId.get(id + "/" + item.service)) || byId.get(id);
  });
  return { ...result, pages: [] };
}

// Refresh must still recognize inventory-only links created by earlier versions.
type InspectionInput = ProviderSelection & Omit<ProviderReviewInput, "kind">;

// Related resources are read-only context. Rebuild every entry from the same
// account before signing and saving. Never accept a displayed graph as proof.
async function inspectRelated(
  ctx: ExecutionContext,
  input: InspectionInput,
  primary: Awaited<ReturnType<typeof connection>>,
) {
  const items = input.related ?? [];
  const keys = new Set([
    resourceRefKey({ kind: input.kind, region: primary.region, id: input.resourceId }),
  ]);
  const groups = new Map<string, ResourceRef[]>();
  if (items.length > maxRelatedResources || !primary.api.discovery)
    throw new ValidationError("Choose a smaller set of related resources on a supported account.");
  for (const item of items) {
    const region = validateSelection({ ...input, kind: item.kind, region: item.region });
    const key = resourceRefKey(item);
    if (region !== item.region || keys.has(key) || item.kind === "ecs")
      throw new ValidationError(
        "Select distinct related resources. Choose ECS services in the cluster picker.",
      );
    keys.add(key);
    const group = JSON.stringify([item.kind, region]);
    const rows = groups.get(group) ?? [];
    rows.push(item);
    groups.set(group, rows);
  }
  const result = await mapConcurrent([...groups.values()], 3, async (refs) => {
    const { kind, region } = refs[0]!;
    const { api, record } =
      region === primary.region ? primary : await resolveImport(ctx, input, region);
    if (
      api.account !== primary.api.account ||
      record.updatedAt?.getTime() !== primary.record.updatedAt?.getTime()
    )
      throw new ConflictError("The account changed. Review again.");
    const rows = await read(() => api.list(kind));
    return refs.map((ref) => {
      const item = rows.find((r) => r.id === ref.id);
      if (!item)
        throw new ConflictError(
          "A related resource is no longer available. Review your selection.",
        );
      return { ...item, kind, region };
    });
  });
  return result.flat().sort((a, b) => resourceRefKey(a).localeCompare(resourceRefKey(b)));
}

export async function providerInventory(ctx: ExecutionContext, input: ProviderSelection) {
  const { api, identity } = await connection(ctx, input);
  if (input.kind === "worker") {
    const [items, lookup] = await Promise.all([
      read(() => api.list(input.kind)),
      workerInventoryOwner(ctx.organizationId, api.account),
    ]);
    return items.map((item) => ({ ...item, ...lookup(item) }));
  }
  const [items, links] = await Promise.all([
    read(() => api.list(input.kind)),
    repos.project.providerImportIds(ctx.organizationId),
  ]);
  const linked = new Map(links.map((row) => [row.identity, row.id]));
  return items.map((item) => ({ ...item, projectId: linked.get(identity(item.id)) }));
}

async function inspect(ctx: ExecutionContext, input: InspectionInput, expected?: string) {
  if (!expected && !isProviderProjectKind(input.kind))
    throw new ValidationError(
      "Choose an application deployment. Infrastructure can only be added to a project as a related resource.",
    );
  const primary = await connection(ctx, input);
  const { api, record, region, identity } = primary;
  if (input.ecs && input.kind !== "ecs")
    throw new ValidationError("Select services only for ECS applications.");
  if (input.ecs) {
    const { services, resources } = input.ecs;
    const names = new Set(services);
    if (
      !names.size ||
      names.size !== services.length ||
      names.size > 100 ||
      new Set(resources.map((r) => r.kind + "/" + r.id)).size !== resources.length ||
      resources.some((r) => !r.services.length || r.services.some((name) => !names.has(name)))
    )
      throw new ValidationError(
        "Choose distinct services and assign each resource to the selected services.",
      );
  }
  const clusterIdentity = input.ecs ? identity(input.resourceId) : undefined;
  const key = input.ecs
    ? identity(JSON.stringify([input.resourceId, [...input.ecs.services].sort()]))
    : identity(input.resourceId);
  if (expected && expected !== key)
    throw new ConflictError("The account on this connection has changed.");
  const list = await read(() => api.list(input.kind));
  const item = list.find((candidate) => candidate.id === input.resourceId);
  if (!item) throw new NotFoundError("Provider deployment");
  if (input.kind === "worker" && !expected)
    await repos.project.assertWorkerAvailable(ctx.organizationId, api.account, item.name);
  const deployment = await read(() => api.inspect(input.kind, item, input.ecs));
  if (input.kind === "worker" && !expected && deployment.managed)
    throw new ConflictError("This Worker is managed by OpenShip. Open its deployment project.");
  if (
    input.kind === "ecs" &&
    (!deployment.ecs ||
      (input.ecs &&
        (deployment.ecs.services.length !== input.ecs.services.length ||
          deployment.ecs.services.some((s) => !input.ecs!.services.includes(s.name)))))
  )
    throw new ConflictError("The selected services changed. Review the cluster again.");
  if (input.related?.length) deployment.related = await inspectRelated(ctx, input, primary);
  const snapshot: ProviderImport = {
    ...deployment,
    provider: input.provider,
    kind: input.kind,
    region,
    credentialId: record.id,
    identity: key,
    clusterIdentity,
    syncedAt: new Date().toISOString(),
  };
  return { snapshot, record, deployment, api };
}

type Inspection = Awaited<ReturnType<typeof inspect>>;
// A stateless confirmation works across API replicas. Re-read on import so a
// client can neither inject metadata nor accept a different live revision.
function sign(ctx: ExecutionContext, { record, snapshot }: Inspection, expiry: number) {
  const { syncedAt, related, ...base } = snapshot;
  const observed = { ...base, related: related?.map(({ status, ...item }) => item) };
  // A rollout can finish and a file system can become available while the
  // review is open. Bind configuration and membership, not runtime counters.
  const reviewed = snapshot.ecs
    ? {
        ...observed,
        components: undefined,
        releases: undefined,
        ecs: {
          services: snapshot.ecs.services.map(({ running, ...service }) => service),
          resources: snapshot.ecs.resources.map(({ status, ...resource }) => resource),
        },
      }
    : observed;
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(
      JSON.stringify([
        "provider-import-v1",
        ctx.organizationId,
        ctx.userId,
        expiry,
        record.updatedAt,
        reviewed,
      ]),
    )
    .digest("hex");
}

export async function reviewProvider(ctx: ExecutionContext, input: ProviderReviewInput) {
  const reviewed = await inspect(ctx, input);
  if (reviewed.deployment.ecs && !input.ecs) {
    const links = await repos.project.linkedClusterServices(
      ctx.organizationId,
      reviewed.snapshot.identity,
    );
    const linked = new Map(links.map((row) => [row.name, row.id]));
    for (const service of reviewed.deployment.ecs.services)
      service.projectId = linked.get(service.name);
    // This inventory can include unrelated services. It cannot be imported.
    return { deployment: reviewed.deployment };
  }
  const expiry = Date.now() + 15 * 60_000;
  return { deployment: reviewed.deployment, proof: `${expiry}.${sign(ctx, reviewed, expiry)}` };
}

export async function importProvider(ctx: ExecutionContext, input: ProviderImportInput) {
  if (input.kind === "ecs" && !input.ecs)
    throw new ValidationError("Choose the services to include.");
  if (input.asDraft && !input.ecs)
    throw new ValidationError("Choose ECS services for the Compose draft.");
  if (input.containers && !input.asDraft)
    throw new ValidationError("Container choices are only valid for a Compose draft.");
  const name = input.name.trim();
  const slug = slugifyProjectName(name);
  if (!name || /[\u0000-\u001f]/.test(name)) throw new ValidationError("Choose a project name.");
  const reviewed = await inspect(ctx, input);
  const expiry = Number(input.proof.split(".")[0]);
  if (
    !/^\d{13}\.[a-f0-9]{64}$/.test(input.proof) ||
    expiry <= Date.now() ||
    !timingSafeEqual(Buffer.from(input.proof.slice(14)), Buffer.from(sign(ctx, reviewed, expiry)))
  )
    throw new ConflictError("This review expired or the deployment changed. Review it again.");
  const model = providerProject(reviewed.snapshot);
  if (!model || (input.kind === "ecs" && !reviewed.snapshot.ecs?.services.length))
    throw new ValidationError("Choose an application or at least one deployed service.");
  const organizationId = ctx.organizationId;
  if (await repos.project.findBySlugInOrg(organizationId, slug))
    throw new ConflictError("A project with this name already exists. Choose another name.");
  const shared = { organizationId, name, slug, gitProvider: null };
  let draft;
  if (input.asDraft) {
    const { ecs, region, credentialId } = reviewed.snapshot;
    if (!ecs || !region) throw new ValidationError("Review this ECS application first.");
    await authorization.authorize(ctx, {
      resourceType: "server",
      resourceId: "*",
      action: "admin",
    });
    const choices = new Map(
      input.containers?.map(({ service, container }) => [service, container]),
    );
    if (
      choices.size !== (input.containers?.length ?? 0) ||
      [...choices.keys()].some(
        (name) => !ecs.services.some((s) => s.name === name && s.containers.length > 1),
      )
    )
      throw new ValidationError(
        "Select a single application container for each multi-container task.",
      );
    const { compose, services, issues, configurationIssue } = ecsComposeDraft(ecs, choices);
    if (issues.length || configurationIssue)
      throw new ValidationError(
        configurationIssue ?? "Choose one supported app container per service.",
      );
    const awsRelease: AwsReleaseDestination = { credentialId, region, kind: "compose", compose };
    if (!supportsAwsBuildMachine(awsRelease))
      throw new ValidationError("Choose a supported AWS region.");
    const { requireManagedReleaseAccount } = await import("../deployments/managed-release");
    await requireManagedReleaseAccount(organizationId, { ...awsRelease, provider: "aws" });
    draft = { awsRelease, services };
  }
  try {
    const { project } = await repos.project.createProjectWithRecords({
      group: shared,
      project: {
        ...shared,
        gitBranch: null,
        autoDeploy: false,
        ...(draft
          ? { framework: "docker-compose", awsRelease: draft.awsRelease }
          : {
              providerImport: reviewed.snapshot,
              framework: model.framework,
              workloadType: model.workloadType,
              hasServer: model.hasServer,
              hasBuild: model.hasBuild,
            }),
      },
      importCredential: reviewed.record,
      services:
        draft?.services.map((row) => ({ sourceId: row.name, row: { ...row, kind: "compose" } })) ??
        [],
      envVars: [],
    });
    return { projectId: project.id };
  } catch (error) {
    if (error instanceof ConflictError) throw error;
    const cause = error instanceof Error ? error.cause : error;
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "23505")
      throw new ConflictError("This deployment is already linked.");
    throw new AppError(
      "Could not save the project. Refresh the inventory and try again.",
      500,
      "IMPORT_SAVE_FAILED",
    );
  }
}

async function linked(ctx: ExecutionContext, input: ProviderLinkInput) {
  await authorize(ctx);
  const project = await repos.project.findByIdInOrganization(input.projectId, ctx.organizationId);
  if (
    !project?.providerImport ||
    project.deletedAt ||
    project.providerImport.identity !== input.identity
  )
    throw new NotFoundError("Linked project");
  const change = project.providerImport.change;
  if (change?.status === "sending" && Date.now() - Date.parse(change.startedAt) < 120_000)
    throw new ConflictError("An update is being submitted. Refresh shortly.");
  return project.providerImport;
}

export async function refreshProvider(ctx: ExecutionContext, input: ProviderLinkInput) {
  const previous = await linked(ctx, input);
  const scope = previous.ecs ? ecsSelection(previous.ecs) : undefined;
  if (previous.kind === "ecs" && !scope) {
    // Older links only stored component names. Freeze their last observed
    // membership so refreshing a shared cluster cannot absorb another project.
    const names = previous.components
      .filter((c) => c.detail.includes(" running · "))
      .map((c) => c.name);
    if (!names.length) throw new ConflictError("Reimport this cluster to choose services.");
    return refreshSnapshot(ctx, input, previous, { services: names, resources: [] }, true);
  }
  return refreshSnapshot(ctx, input, previous, scope, false);
}

async function inspectLinked(
  ctx: ExecutionContext,
  previous: ProviderImport,
  scope: ProviderReviewInput["ecs"],
  legacy: boolean,
) {
  const result = await inspect(
    ctx,
    {
      connectionId: previous.credentialId,
      provider: previous.provider,
      kind: previous.kind,
      region: previous.region,
      resourceId: previous.id,
      related: previous.related?.map(({ kind, region, id }) => ({ kind, region, id })),
      ecs: scope,
    },
    legacy ? undefined : previous.identity,
  );
  const { snapshot } = result;
  if (legacy && snapshot.clusterIdentity !== previous.identity)
    throw new ConflictError("The account on this connection has changed.");
  if (
    previous.ecs?.services.some((s) => {
      const current = snapshot.ecs?.services.find((next) => next.name === s.name);
      return !current || s.id !== current.id || (s.createdAt && s.createdAt !== current.createdAt);
    })
  )
    throw new ConflictError("An ECS service was replaced. Review the selection again.");
  return result;
}

async function refreshSnapshot(
  ctx: ExecutionContext,
  input: ProviderLinkInput,
  previous: ProviderImport,
  scope: ProviderReviewInput["ecs"],
  legacy: boolean,
) {
  const { snapshot, record } = await inspectLinked(ctx, previous, scope, legacy);
  // A Worker can report a script etag even when its deployment history is
  // unavailable. Keep the retry guard until we can see the live deployment.
  const missingWorkerDeployment = snapshot.kind === "worker" && !snapshot.releases[0]?.id;
  if (previous.change && (previous.change.status === "accepted" || missingWorkerDeployment))
    snapshot.change = previous.change;
  await repos.project.refreshProviderImport(
    ctx.organizationId,
    input.projectId,
    previous,
    snapshot,
    record,
  );
  return snapshot;
}

export async function unlinkProvider(ctx: ExecutionContext, input: ProviderLinkInput) {
  const previous = await linked(ctx, input);
  await repos.project.unlinkProviderImport(ctx.organizationId, input.projectId, previous);
  return { success: true as const };
}

async function operations(ctx: ExecutionContext, input: ProviderControlInput) {
  const previous = await linked(ctx, input);
  await authorization.authorize(ctx, { resourceType: "server", resourceId: "*", action: "admin" });
  if (
    !supportsProviderControls(previous.kind) ||
    (previous.kind === "ecs"
      ? !previous.ecs?.services.some((s) => s.name === input.service)
      : input.service !== undefined)
  )
    throw new ValidationError("Choose a supported deployment and an imported service.");
  if (previous.change?.status === "sending" || previous.change?.status === "unknown")
    throw new ConflictError("Refresh the previous submission before making another change.");
  const inspection = await inspectLinked(
    ctx,
    previous,
    previous.ecs ? ecsSelection(previous.ecs) : undefined,
    false,
  );
  const { record, api, snapshot } = inspection;
  if (
    !api.operations ||
    (previous.kind === "ecs" && record.publicFields.administratorAccess !== "on")
  )
    throw new AppError(
      "This connection does not allow changes to this deployment.",
      403,
      "PROVIDER_CONTROL_DENIED",
    );
  if (snapshot.kind === "worker")
    await repos.project.assertWorkerAvailable(ctx.organizationId, api.account, snapshot.name, {
      id: input.projectId,
      kind: "import",
    });
  const available = await read(() => api.operations!(snapshot, input.service));
  // The client selects an operation by name. Credential material, SDK calls
  // and write handles never leave the provider adapter.
  const signReview = (expiry: number) =>
    createHmac("sha256", env.BETTER_AUTH_SECRET)
      .update(
        JSON.stringify([
          "provider-change-v1",
          sign(ctx, inspection, expiry),
          input.projectId,
          previous.syncedAt,
          previous.change,
          input.service,
          available.map(({ control, state }) => [control, state]),
        ]),
      )
      .digest("hex");
  return { previous, inspection, available, signReview };
}

export async function providerControls(ctx: ExecutionContext, input: ProviderControlInput) {
  const { available, signReview } = await operations(ctx, input);
  const expiry = Date.now() + 5 * 60_000;
  return { proof: `${expiry}.${signReview(expiry)}`, controls: available.map((o) => o.control) };
}

export async function changeProvider(ctx: ExecutionContext, input: ProviderChangeInput) {
  if (input.confirmed !== true)
    throw new ValidationError("Confirm this change to the live deployment.");
  const { previous, inspection, available, signReview } = await operations(ctx, input);
  const expiry = Number(input.proof.split(".")[0]);
  if (
    !/^\d{13}\.[a-f0-9]{64}$/.test(input.proof) ||
    expiry <= Date.now() ||
    !timingSafeEqual(Buffer.from(input.proof.slice(14)), Buffer.from(signReview(expiry)))
  )
    throw new ConflictError("The deployment changed or the review expired. Review it again.");
  const { kind, target, value } = input;
  const operation = available.find((o) => o.control.kind === kind && o.control.target === target);
  if (
    !operation ||
    (kind === "scale"
      ? !validReplicaChange(value, operation.control.current)
      : kind === "release"
        ? !operation.control.choices?.some((v) => v.id === value)
        : value !== undefined)
  )
    throw new ValidationError("Select an available action, target and value.");
  const { snapshot, record } = inspection;
  const change = {
    kind,
    target,
    ...(value !== undefined && { value }),
    startedAt: new Date().toISOString(),
  };
  const pending: ProviderImport = { ...snapshot, change: { ...change, status: "sending" } };
  const save = (from: ProviderImport, to: ProviderImport) =>
    repos.project.refreshProviderImport(ctx.organizationId, input.projectId, from, to, record);
  // Claim the exact linked snapshot before any external side effect. A racing
  // refresh, unlink or submission loses the compare-and-swap. A crashed writer
  // can be reconciled by a fresh read after its bounded request has expired.
  await save(previous, pending);
  if (operation.beforeApply) {
    try {
      await read(operation.beforeApply);
    } catch (error) {
      // No write was sent. Restore the reviewed state rather than reporting
      // an ambiguous submission or preventing the operator from unlinking.
      await save(pending, previous);
      throw error;
    }
  }
  const [outcome] = await Promise.allSettled([
    Promise.resolve().then(() => operation.apply(value, input.proof.slice(14))),
  ]);
  const result: ProviderImport = {
    ...pending,
    change: { ...change, status: outcome.status === "fulfilled" ? "accepted" : "unknown" },
  };
  try {
    await save(pending, result);
  } catch {
    throw new ConflictError(
      "The provider may have accepted this request. Refresh the project before trying again.",
    );
  }
  if (outcome.status === "rejected")
    throw new AppError(
      "The provider change could not be confirmed. Refresh the project and check its status before retrying.",
      502,
      "PROVIDER_CHANGE_UNCONFIRMED",
    );
  return result;
}
