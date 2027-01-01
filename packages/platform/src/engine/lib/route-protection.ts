import {
  AppError,
  NotFoundError,
  hasRouteProtection,
  isWildcardHostname,
  normalizeCustomHostname,
  projectDomainCapabilities,
  supportsCloudflareOrigin,
  type DeployTarget,
} from "@repo/core";
import {
  createRouteProtection,
  revokeRouteSessions,
  assertRouteProtection,
  type RouteProtection,
  type RouteConfig,
} from "@repo/adapters";
import { repos, type Domain, type Project } from "@repo/db";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { assertResourceInOrg } from "./resource-access";
import { withProjectRuntimeLock } from "./project-runtime-lock";
import { createProvisionLock } from "./provision-lock";
import { findActiveDeployment } from "./active-deployment";
import {
  disposePlatform,
  resolveDeploymentPlatform,
  type DeploymentMeta,
} from "./deployment-runtime";
import { resolveProjectDeployTarget } from "../modules/projects/project-deploy-target";
import { domainExecution } from "../modules/domains/domain-execution";
import { env } from "../config";
import type { ExecutionContext } from "../../context";
import type { RouteProtectionInput, RouteProtectionStatus } from "@repo/contracts";

function publicOptions(policy: RouteProtection) {
  return { mode: policy.mode ?? "page" as const, username: policy.username ?? "visitor",
    sessionSeconds: policy.sessionSeconds, ...(policy.loginHtml ? { loginHtml: policy.loginHtml } : {}) };
}

/** Policy edits and publication share ownership without upgrading host/build admission. */
export function withRouteProtectionLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  return createProvisionLock(`route-protection:${projectId}`).run(work);
}

function hostnameOf(input: string): string {
  const hostname = normalizeCustomHostname(input);
  if (!hostname || hostname !== input.trim().toLowerCase() || isWildcardHostname(hostname))
    throw new AppError(
      "Choose an exact hostname, without a URL or wildcard.",
      400,
      "INVALID_DOMAIN",
    );
  return hostname;
}

async function selfHostedProject(
  ctx: Pick<ExecutionContext, "organizationId">,
  id: string,
): Promise<Project> {
  const project = await repos.project.findById(id);
  assertResourceInOrg(project, "Project", ctx.organizationId, id);
  await assertSelfHostedEdge(project);
  if (project.deletionInProgress)
    throw new AppError("Project cleanup is pending.", 409, "PROJECT_DELETION_PENDING");
  return project;
}

async function assertSelfHostedEdge(project: Project) {
  const target = await resolveProjectDeployTarget(project);
  if (
    env.CLOUD_MODE ||
    !projectDomainCapabilities({ ...project, deployTarget: target.deployTarget }).selfHostedEdge ||
    (project.serverId &&
      !(await repos.server.getInOrganization(project.serverId, project.organizationId)))
  ) {
    throw new AppError(
      "Route protection requires a self-hosted OpenShip edge.",
      400,
      "ROUTE_PROTECTION_UNSUPPORTED",
    );
  }
}

export async function listRouteProtection(
  ctx: ExecutionContext,
  projectId: string,
): Promise<RouteProtectionStatus[]> {
  await selfHostedProject(ctx, projectId);
  return Promise.all((await repos.routeProtection.list(projectId)).map(async (row) => {
    const result: RouteProtectionStatus = {
      hostname: row.hostname, enabled: row.enabled,
      ...(row.cloudflareOnly && { cloudflareOnly: true }),
      status: (!row.enabled || row.hasSecret) && row.revision === row.appliedRevision ? "applied" : "pending",
    };
    if (row.enabled && row.hasSecret) {
      const current = await repos.routeProtection.readPrivate(projectId, row.hostname);
      try {
        const policy = current && privatePolicy(current);
        if (policy) result.options = publicOptions(policy);
        if (!policy || current.revision !== row.revision) result.status = "pending";
      } catch (error) {
        // Missing/corrupt imported credentials must stay editable, but never
        // appear applied or expose private policy material in a read response.
        if (!(error instanceof AppError) || !["ROUTE_PROTECTION_SECRET_MISSING", "ROUTE_PROTECTION_SECRET_INVALID"].includes(error.code ?? "")) throw error;
        result.status = "pending";
      }
    }
    return result;
  }));
}

function privatePolicy(row: { enabled: boolean; secret: string | null }): RouteProtection | null {
  if (!row.enabled) return null;
  if (!row.secret)
    throw new AppError(
      "This private route has no restored password. Save a new password before publishing it.",
      409,
      "ROUTE_PROTECTION_SECRET_MISSING",
    );
  try {
    const policy: unknown = JSON.parse(row.secret);
    assertRouteProtection(policy);
    return policy;
  } catch {
    // Never include the serialized verifier or signing key in an error.
    throw new AppError(
      "The saved route protection is invalid. Save a new password before publishing it.",
      409,
      "ROUTE_PROTECTION_SECRET_INVALID",
    );
  }
}

/** Preview settings contain only a reference to an existing encrypted policy. */
export async function readPreviewRouteProtection(
  ctx: Pick<ExecutionContext, "organizationId">,
  source: Project,
  settings = source.previewSettings,
) {
  if (!settings?.protectionHostname) return null;
  const hostname = hostnameOf(settings.protectionHostname);
  if (!settings.baseDomain)
    throw new AppError(
      "Protected previews require a custom preview base domain.",
      400,
      "PREVIEW_ROUTE_PROTECTION_REQUIRED",
    );
  await selfHostedProject(ctx, source.id);
  const owner = await repos.domain.findByHostname(hostname);
  if (
    owner &&
    (owner.projectId !== source.id || owner.externalIngress || owner.domainType === "free")
  )
    throw new AppError(
      "Choose a protected custom hostname owned by this source project.",
      400,
      "PREVIEW_ROUTE_PROTECTION_REQUIRED",
    );
  const row = await repos.routeProtection.readPrivate(source.id, hostname);
  const policy = row && privatePolicy(row);
  if (!row || !policy)
    throw new AppError(
      "Save a password for the selected source hostname before enabling protected previews.",
      409,
      "PREVIEW_ROUTE_PROTECTION_REQUIRED",
    );
  return { row, policy };
}

/** No plaintext password or source session key is copied into a preview. A
 * deterministic child key makes duplicate deliveries and concurrent retries safe. */
export async function inheritPreviewRouteProtection(projectId: string, hostname: string) {
  const intent = await repos.pullRequestPreview.findByProject(projectId);
  if (!intent) return;
  const source = await repos.project.findByIdInOrganization(
    intent.sourceProjectId,
    intent.organizationId,
  );
  if (!source)
    throw new AppError("Preview source is unavailable.", 409, "PREVIEW_ROUTE_PROTECTION_REQUIRED");
  if (!source.previewSettings?.protectionHostname) return;
  if (!source.previewSettings.enabled || source.deletedAt || source.deletionInProgress)
    throw new AppError(
      "Preview deployments are disabled.",
      409,
      "PREVIEW_ROUTE_PROTECTION_REQUIRED",
    );
  const child = await repos.project.findByIdInOrganization(projectId, intent.organizationId);
  if (!child || child.environmentType !== "preview")
    throw new AppError("Preview ownership is invalid.", 409, "PREVIEW_ROUTE_PROTECTION_REQUIRED");
  await selfHostedProject({ organizationId: intent.organizationId }, child.id);
  const inherited = await readPreviewRouteProtection(
    { organizationId: intent.organizationId },
    source,
  );
  if (!inherited)
    throw new AppError(
      "Preview password protection is unavailable.",
      409,
      "PREVIEW_ROUTE_PROTECTION_REQUIRED",
    );
  const domain = hostnameOf(hostname);
  // Only the password is inherited. A change to the source hostname's network
  // policy must not replace the preview's signing key.
  const identity = (version: string) => {
    const scope = JSON.stringify([source.id, version, child.id, domain]);
    return { scope, revision: createHash("sha256").update(scope).digest("hex") };
  };
  const { scope, revision } = identity(inherited.policy.version);
  const prior = await repos.routeProtection.readPrivate(child.id, domain);
  // Existing previews used the whole route revision. Keep them valid on upgrade.
  if (
    prior?.enabled &&
    prior.secret &&
    (prior.revision === revision || prior.revision === identity(inherited.row.revision).revision)
  ) {
    privatePolicy(prior);
    return prior;
  }
  const derive = (purpose: string) =>
    createHmac("sha256", Buffer.from(inherited.policy.signingKey, "hex"))
      .update(`${purpose}:${scope}`)
      .digest("hex");
  const policy = {
    ...inherited.policy,
    version: derive("preview-version").slice(0, 32),
    signingKey: derive("preview-signing-key"),
  };
  const secret = JSON.stringify(policy);
  await repos.routeProtection.save(child.id, domain, revision, secret);
  return { hostname: domain, revision, appliedRevision: null, enabled: true, secret };
}

/** Rotation/revocation is retried by the existing durable preview reconciler. */
export async function syncPreviewRouteProtection(ctx: ExecutionContext, projectId: string) {
  for (const domain of await repos.domain.listByProject(projectId)) {
    const row = await inheritPreviewRouteProtection(projectId, domain.hostname);
    if (row && row.appliedRevision !== row.revision) {
      const status = await changeRouteProtection(ctx, projectId, {
        hostname: domain.hostname,
        action: "retry",
      });
      if (status.status !== "applied")
        throw new AppError(
          "Preview password protection is pending on the edge.",
          409,
          "PREVIEW_ROUTE_PROTECTION_REQUIRED",
        );
    }
  }
}

/** Resolve the saved policy once; acknowledge that revision only after publication. */
export async function resolveProjectRouteProtection(
  project: Project,
  hostname: string,
): Promise<{
  routeOptions: Pick<RouteConfig, "protection" | "cloudflareOnly" | "terminatesTlsLocally">;
  onApplied?: () => Promise<void>;
}> {
  const projectId = project.id;
  await inheritPreviewRouteProtection(projectId, hostname);
  const row = await repos.routeProtection.readPrivate(projectId, hostname.toLowerCase());
  // The database owns the policy for managed project routes. Do not inherit a
  // sidecar password left by a previous project that used this hostname.
  if (!row) return { routeOptions: { protection: null, cloudflareOnly: false } };
  const owner = await repos.domain.findByHostname(hostname);
  if (owner?.projectId !== projectId)
    throw new AppError(
      "Route protection requires this project to own the hostname.",
      409,
      "ROUTE_OWNER_CHANGED",
    );
  if (row.cloudflareOnly) {
    await assertSelfHostedEdge(project);
    assertCloudflareOrigin(owner);
  }
  const protection = privatePolicy(row);
  const { hostname: savedHostname, revision, appliedRevision } = row;
  return {
    routeOptions: {
      protection,
      cloudflareOnly: row.cloudflareOnly === true,
      ...(protection
        ? { terminatesTlsLocally: !owner.externalIngress && owner.domainType !== "free" }
        : {}),
    },
    onApplied:
      appliedRevision !== revision
        ? () => repos.routeProtection.markApplied(projectId, savedHostname, revision)
        : undefined,
  };
}

function assertCloudflareOrigin(domain: Domain | null | undefined) {
  if (!domain || !supportsCloudflareOrigin(domain))
    throw new AppError(
      "Cloudflare origin protection requires a custom hostname served by the OpenShip edge.",
      400,
      "ROUTE_PROTECTION_UNSUPPORTED",
    );
}

/** A durable intent precedes edge publication. Only an acknowledged, validated
 * reload is reported applied. A crash/error keeps an explicit retryable pending
 * state; an old protected vhost remains protected on a failed update. */
export async function changeRouteProtection(
  ctx: ExecutionContext,
  projectId: string,
  input: RouteProtectionInput,
): Promise<RouteProtectionStatus> {
  const hostname = hostnameOf(input.hostname);
  // Expensive derivation happens after authorization, before acquiring the route lock.
  await selfHostedProject(ctx, projectId);
  const prepared =
    input.action === "protect" ? await createRouteProtection(input.password) : undefined;
  return withProjectRuntimeLock(projectId, () =>
    withRouteProtectionLock(projectId, async () => {
      const project = await selfHostedProject(ctx, projectId);
      const intent = await repos.pullRequestPreview.findByProject(projectId);
      if (intent) {
        const source = await repos.project.findByIdInOrganization(
          intent.sourceProjectId,
          ctx.organizationId,
        );
        if (source?.previewSettings?.protectionHostname && input.action !== "retry")
          throw new AppError(
            "Manage inherited preview passwords and sessions on the source hostname.",
            409,
            "PREVIEW_ROUTE_PROTECTION_MANAGED",
          );
      }
      if (input.action === "unlock" && project.previewSettings?.protectionHostname === hostname)
        throw new AppError(
          "Remove the preview protection reference after cleaning up its previews before unlocking this hostname.",
          409,
          "PREVIEW_ROUTE_PROTECTION_MANAGED",
        );
      const domain = await repos.domain.findByHostname(hostname);
      if (domain && domain.projectId !== projectId)
        throw new NotFoundError("Project domain", hostname);
      if (domain && (domain.externalIngress || domain.domainType === "free"))
        throw new AppError(
          "Route protection requires a custom hostname served by your own edge.",
          400,
          "ROUTE_PROTECTION_HTTPS_REQUIRED",
        );
      if (domain) await domainExecution(ctx, domain.id);
      const prior = await repos.routeProtection.readPrivate(projectId, hostname);
      const cloudflareOnly = input.action === "cloudflare" ? input.cloudflareOnly : prior?.cloudflareOnly === true;
      if (cloudflareOnly) assertCloudflareOrigin(domain);
      if ((input.action === "revoke" || input.action === "configure") && !prior?.secret)
        throw new AppError(
          "This route has no saved password.",
          400,
          "ROUTE_PROTECTION_NOT_ENABLED",
        );
      if (input.action === "retry" && !prior) throw new NotFoundError("Route protection", hostname);
      let policy = prepared ?? (input.action === "unlock" || !prior ? null : privatePolicy(prior));
      if (input.action === "revoke" && policy) policy = revokeRouteSessions(policy);
      if ((input.action === "protect" || input.action === "configure") && input.options && policy) {
        // Changing the presentation or lifetime revokes old sessions too.
        policy = revokeRouteSessions({ ...policy, ...input.options, loginHtml: input.options.loginHtml });
        assertRouteProtection(policy);
      }
      const revision = input.action === "retry" ? prior!.revision : randomBytes(16).toString("hex");
      if (input.action !== "retry")
        await repos.routeProtection.save(
          projectId,
          hostname,
          revision,
          policy === null ? null : JSON.stringify(policy),
          cloudflareOnly,
        );
      if (input.action !== "cloudflare" && project.previewSettings?.protectionHostname === hostname)
        for (const preview of await repos.pullRequestPreview.list(project.id, ctx.organizationId))
          if (preview.projectId) await repos.pullRequestPreview.enqueue(preview);
      const result: RouteProtectionStatus = {
        hostname,
        enabled: policy !== null,
        ...(cloudflareOnly && { cloudflareOnly: true }),
        status: "pending",
        ...(policy ? { options: publicOptions(policy) } : {}),
      };
      const deployment = await findActiveDeployment(project);
      if (!domain || !deployment) return result;
      const resolved = await resolveDeploymentPlatform((deployment.meta ?? {}) as DeploymentMeta, {
        organizationId: ctx.organizationId,
      });
      try {
        const routing = resolved.platform.routing;
        if (!routing?.setRouteProtection)
          throw new AppError(
            "This edge does not support route protection.",
            400,
            "ROUTE_PROTECTION_UNSUPPORTED",
          );
        if (await routing.setRouteProtection(hostname, policy, cloudflareOnly)) {
          await repos.routeProtection.markApplied(projectId, hostname, revision);
          return { ...result, status: "applied" };
        }
        return result;
      } finally {
        await disposePlatform(resolved);
      }
    }),
  );
}

/** Admission guard for target changes: never move a private site to an edge that
 * cannot enforce its policy. Unlock first, or keep it on a self-hosted target. */
export async function assertRouteProtectionTarget(
  project: Pick<Project, "id">,
  target: DeployTarget | undefined | null,
) {
  if (
    !projectDomainCapabilities({ deployTarget: target }).selfHostedEdge &&
    (await repos.routeProtection.list(project.id)).some(hasRouteProtection)
  ) {
    throw new AppError(
      "This project has protected routes. Keep it on a self-hosted HTTPS edge, or remove protection before changing targets.",
      409,
      "ROUTE_PROTECTION_UNSUPPORTED",
    );
  }
}
