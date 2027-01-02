import { isManagedMailId } from "@repo/contracts/managed-mail";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { enrichErrorContext } from "@repo/core/diagnostics/node";
import { randomUUID } from "node:crypto";
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
  ORG_SINGLETON_RESOURCE_TYPES,
  RESOURCE_TYPES,
  capabilityFor,
  capabilityAction,
  capabilityRoot,
  isCapability,
  type Capability,
  type GrantPermission,
  type Permission,
  type ResourceType,
} from "@repo/core";
import {
  freezeContext,
  type ContextRole,
  type ExecutionContext,
  type VerifiedIdentity,
} from "./context";

export const ORG_SINGLETON_RESOURCES: ReadonlySet<string> = new Set(ORG_SINGLETON_RESOURCE_TYPES);

/** Checked children include environment variables and build sessions, which are not grant-row types. */
export const CHECKED_RESOURCE_TYPES = [...RESOURCE_TYPES, "env_var", "build_session"] as const;
export type CheckedResourceType = (typeof CHECKED_RESOURCE_TYPES)[number];

const CHECKED_RESOURCE_SET: ReadonlySet<string> = new Set(CHECKED_RESOURCE_TYPES);

export function isCheckedResourceType(type: string): type is CheckedResourceType {
  return CHECKED_RESOURCE_SET.has(type);
}

export interface PermissionInput {
  resourceType: CheckedResourceType;
  resourceId: string;
  action: Permission;
  /** "all" requires a wildcard grant. Only project listings that authorize rows before
   * aggregation may opt into "filtered-project-list" to admit individual read grants. */
  scope?: "list" | "all" | "filtered-project-list";
  /** Only on creation. A combined deploy also needs ongoing access to the new project. */
  projectCreate?: boolean | "and-deploy";
  /**
   * The fine-grained capability that also satisfies this check, for a check on a
   * ROOT made on behalf of one of its children (list a project's domains, trigger
   * a deploy). Omitted, it is derived from `resourceType` + `action`.
   */
  capability?: Capability;
}

export const FILTERED_PROJECT_LIST = {
  resourceType: "project", resourceId: "*", action: "read", scope: "filtered-project-list",
} as const satisfies PermissionInput;

export function projectWritePermission(resourceId: string): PermissionInput {
  return { resourceType: "project", resourceId, action: "write" };
}

export const PROJECT_CREATE = { ...projectWritePermission("*"), projectCreate: true } as const;

export function deploymentPermission(projectId: string): PermissionInput {
  return { ...projectWritePermission(projectId), capability: "deployments:trigger" };
}

/** For a combined create and deploy, only a scoped creator receives a grant
 * on the new project in the insert transaction. Other callers need write access. */
export function publishProjectPermission(projectId?: string): PermissionInput {
  return projectId === undefined
    ? { ...PROJECT_CREATE, projectCreate: "and-deploy" }
    : deploymentPermission(projectId);
}

export function serverWritePermission(serverId: string): PermissionInput {
  return { resourceType: "server", resourceId: serverId, action: "write" };
}

export interface PermissionGrantSource {
  findForResource(
    orgId: string,
    userId: string,
    type: ResourceType,
    id: string,
  ): Promise<{ permissions: readonly GrantPermission[] } | null>;
  /** Optional for existing SDK adapters that support only direct and wildcard lookups. */
  listByMember?(orgId: string, userId: string): Promise<ReadonlyArray<{
    resourceType: ResourceType; resourceId: string; permissions: readonly GrantPermission[];
  }>>;
}

export interface PermissionMembership {
  id: string;
  role?: string | null;
}
type Lookup<T> = Promise<T | null | undefined>;
type Owned = { organizationId: string | null };
type ProjectChild = { projectId: string | null };
type BackupChild = { destinationId: string | null };

/** Narrow repository ports: no database import, global bootstrap, or application dependency. */
export interface PermissionRepositories {
  member: { find(orgId: string, userId: string): Lookup<PermissionMembership> };
  resourceGrant: PermissionGrantSource;
  project: {
    findById(id: string): Lookup<Owned & { providerImport?: unknown }>;
    findEnvVarById(id: string): Lookup<ProjectChild>;
  };
  server: { get(id: string, includeBuildOnly?: boolean): Lookup<Owned> };
  managedMail?: { owner(id: string): Lookup<string> };
  backupDestination: { findById(id: string): Lookup<Owned> };
  deployment: {
    findById(id: string): Lookup<ProjectChild>;
    findBuildSession(id: string): Lookup<{ deploymentId: string | null }>;
  };
  domain: { findById(id: string): Lookup<ProjectChild> };
  service: { findById(id: string): Lookup<ProjectChild> };
  backupPolicy: { findById(id: string): Lookup<BackupChild> };
  backupRun: { findById(id: string): Lookup<BackupChild> };
  backupRestore: { findById(id: string): Lookup<BackupChild> };
}

export interface AuthorizationDependencies {
  repos: PermissionRepositories;
  grantSourceFor(ctx: ExecutionContext): PermissionGrantSource;
  /** A self-hosted gateway can authorize upstream account resources before forwarding. */
  cloud?: { isCanonical(): boolean; isLinked(organizationId: string): Promise<boolean> };
  now?: () => number;
}

export interface PermissionOptions {
  /** Without an override, grants supplies the member lookup for legacy callers.
   * A scoped credential supplies a second constraint alongside the member. */
  roleOverride?: "restricted";
  grants: PermissionGrantSource;
}

interface ResolvedResource {
  orgId: string;
  rootType: ResourceType;
  rootId: string;
}

export const PROJECT_ROOTED: ReadonlySet<CheckedResourceType> = new Set([
  "project",
  "deployment",
  "domain",
  "service",
  "env_var",
  "build_session",
]);

/** Shared role ceiling for execution and discovery; restricted roles use grants. */
export function roleAllowsResourceType(
  role: "owner" | "admin" | "member",
  type: CheckedResourceType,
  action: Permission,
): boolean {
  if (role === "owner") return true;
  if (role === "admin") return type !== "billing";
  return action !== "admin" && type !== "billing" && type !== "audit";
}

export function permitsAction(permissions: readonly GrantPermission[], action: Permission): boolean {
  switch (action) {
    case "read":
      return permissions.some((p) => p === "read" || p === "write" || p === "admin");
    case "write":
      return permissions.some((p) => p === "write" || p === "admin");
    case "admin":
      return permissions.includes("admin");
    case "create":
      return false; // Collection-only, handled by projectCreate below.
    default: {
      const _exhaustive: never = action;
      return false;
    }
  }
}

function membershipRole(member: PermissionMembership): ContextRole | null {
  const role = member.role ?? "member";
  return role === "owner" || role === "admin" || role === "member" || role === "restricted"
    ? role
    : null;
}

function isUserSession(ctx: ExecutionContext) {
  return (ctx.sessionKind === "cookie" || ctx.sessionKind === "bearer") &&
    ctx.source !== "system" && ctx.source !== "webhook" &&
    !ctx.tokenScope && !ctx.credential && !ctx.principalKind;
}

/**
 * Does a grant authorize this check? Its coarse level, or — for a resource tree
 * that defines one — the capability the check maps to (`domain`+`admin` ⇒
 * `domains:delete`). A capability never satisfies a different check.
 */
export function grantPermits(permissions: readonly GrantPermission[], input: PermissionInput): boolean {
  // Explicit capabilities are only for checks on their parent, at their own
  // action. A mistaken read capability must never satisfy an admin operation.
  if (input.capability && (!isCapability(input.capability) ||
    capabilityRoot(input.capability) !== input.resourceType ||
    capabilityAction(input.capability) !== input.action)) return false;
  if (permitsAction(permissions, input.action)) return true;
  const capability = input.capability ?? capabilityFor(input.resourceType, input.action);
  return !!capability && permissions.includes(capability);
}

export function credentialExpired(ctx: Pick<ExecutionContext, "credential">, now = Date.now): boolean {
  const expiresAt = ctx.credential?.expiresAt;
  return expiresAt != null && (!Number.isFinite(expiresAt) || expiresAt <= now());
}

export function withinOrganizationScope(ctx: ExecutionContext, org: string): boolean {
  if (ctx.scopeMode === "fixed" && ctx.organizationId !== org) return false;
  if (ctx.tokenScope && !ctx.tokenScope.tokenId) return false;
  const bound = ctx.credential?.organizationId ?? (ctx.tokenScope ? ctx.organizationId : null);
  return !bound || bound === org;
}

/** The existing API policy, with persistence and cloud linkage supplied by its owner. */
export function createAuthorization(deps: AuthorizationDependencies) {
  const { repos } = deps;
  const now = deps.now ?? Date.now;
  const canForward = () => !!deps.cloud && !deps.cloud.isCanonical();

  async function loadRootOrgId(type: ResourceType, id: string): Promise<string | null> {
    switch (type) {
      case "project":
        return (await repos.project.findById(id))?.organizationId ?? null;
      case "server":
      case "mail_server":
        if (type === "mail_server" && isManagedMailId(id)) return await repos.managedMail?.owner(id) ?? null;
        return (await repos.server.get(id, type === "server").catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return null; }))?.organizationId ?? null;
      case "backup_destination":
        return (await repos.backupDestination.findById(id))?.organizationId ?? null;
      case "billing":
      case "audit":
        return id === "*" ? null : id;
      default:
        return null;
    }
  }

  async function resolveResourceOrg(
    type: CheckedResourceType,
    id: string,
  ): Promise<ResolvedResource | null> {
    const direct = await loadRootOrgId(type as ResourceType, id);
    if (direct) return { orgId: direct, rootType: type as ResourceType, rootId: id };
    let rootType: ResourceType = "project";
    let rootId: string | null | undefined;
    switch (type) {
      case "deployment":
        rootId = (await repos.deployment.findById(id))?.projectId;
        break;
      case "domain":
        rootId = (await repos.domain.findById(id))?.projectId;
        break;
      case "service":
        rootId = (await repos.service.findById(id))?.projectId;
        break;
      case "env_var":
        rootId = (await repos.project.findEnvVarById(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return null; }))?.projectId;
        break;
      case "backup_policy":
        rootType = "backup_destination";
        rootId = (await repos.backupPolicy.findById(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return null; }))?.destinationId;
        break;
      case "backup_run":
        rootType = "backup_destination";
        rootId = (await repos.backupRun.findById(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return null; }))?.destinationId;
        break;
      case "backup_restore":
        rootType = "backup_destination";
        rootId = (await repos.backupRestore.findById(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return null; }))?.destinationId;
        break;
      case "build_session": {
        const session = await repos.deployment.findBuildSession(id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return null; });
        rootId = session?.deploymentId
          ? (await repos.deployment.findById(session.deploymentId))?.projectId
          : null;
        break;
      }
      default:
        return null;
    }
    if (!rootId) return null;
    const orgId = await loadRootOrgId(rootType, rootId);
    return orgId ? { orgId, rootType, rootId } : null;
  }

  /** Resolve tenancy and the grant root together. A decision must use the same
   * resource it checked for ownership, even if a child is reassigned concurrently. */
  async function resolveTarget(
    input: PermissionInput,
    scopeOrg: string | null,
  ): Promise<{ orgId: string; root?: ResolvedResource | null } | null> {
    if (input.scope === "list" || input.resourceId === "*") return scopeOrg ? { orgId: scopeOrg } : null;
    // Imported deployments are observations. No project mutation may treat
    // their missing server binding as permission to use the local runtime.
    if (input.resourceType === "project" && input.action !== "read") {
      const project = await repos.project.findById(input.resourceId);
      if (project) {
        if (project.providerImport || !project.organizationId) return null;
        const orgId = project.organizationId;
        return { orgId, root: { orgId, rootType: "project", rootId: input.resourceId } };
      }
    } else {
      const resource = await resolveResourceOrg(input.resourceType, input.resourceId);
      if (resource) return { orgId: resource.orgId, root: resource };
    }
    const cloudMail = input.resourceType === "mail_server" && isManagedMailId(input.resourceId);
    if (!canForward() || (!PROJECT_ROOTED.has(input.resourceType) && input.resourceType !== "server" && !cloudMail) || !scopeOrg) return null;
    return (await deps.cloud!.isLinked(scopeOrg).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/authorization"); return false; }))
      ? { orgId: scopeOrg, root: null } : null;
  }

  async function allowsMember(
    member: PermissionMembership,
    userId: string,
    organizationId: string,
    input: PermissionInput,
    opts?: PermissionOptions,
    ctx?: ExecutionContext,
    resolvedRoot?: ResolvedResource | null,
  ): Promise<boolean> {
    // Runtime callers cannot rely on the TypeScript union, including callers
    // whose role would otherwise bypass individual grant checks.
    if (!["read", "write", "admin", "create"].includes(input.action)) return false;
    const persistedRole = membershipRole(member);
    if (!persistedRole) return false;
    const scoped = opts?.roleOverride === "restricted";
    if (scoped && !opts.grants) return false;
    // Sender management is workspace-wide. Existing billing grants retain
    // their scope. Only a signed-in Cloud admin gains additional access,
    // never a linked instance or a credential acting on the admin's behalf.
    // Internal key/replay checks revalidate the issuer's membership directly.
    if (input.resourceType === "mail_sender" && input.resourceId === "*") {
      if (input.action !== "admin" && input.action !== "read") return false;
      if (persistedRole === "admin" && deps.cloud?.isCanonical() &&
          !scoped && (!ctx || isUserSession(ctx))) return true;
      input = { ...input, resourceType: "billing" };
    }
    // A token narrows its user's current authority. A previously minted grant
    // must not retain administration after that user is demoted to member.
    if (persistedRole !== "restricted") {
      if (!roleAllowsResourceType(persistedRole, input.resourceType, input.action)) return false;
      if (!scoped) return true;
    }
    let root = resolvedRoot;
    if (input.resourceId === "*") {
      root = { orgId: organizationId, rootType: input.resourceType as ResourceType, rootId: "*" };
    } else if (root === undefined) {
      root = await resolveResourceOrg(input.resourceType, input.resourceId);
    }
    if (!root) {
      // Cloud sub-resources cannot be traced to a project locally. Only a
      // project itself can use its upstream id as the directly granted root.
      if (canForward() && input.resourceType === "project") {
        root = { orgId: organizationId, rootType: "project", rootId: input.resourceId };
      } else return false;
    }
    if (root.orgId !== organizationId) return false;
    // A restricted member and their scoped credential have independent grants.
    // Check both against the same resolved target, including for collections.
    if (persistedRole === "restricted") {
      const memberGrants = scoped ? repos.resourceGrant : opts?.grants ?? repos.resourceGrant;
      if (!await grantAllows(memberGrants, root, userId, input, "member")) return false;
    }
    return scoped ? grantAllows(opts.grants, root, userId, input, "credential") : true;
  }

  async function grantAllows(
    source: PermissionGrantSource, root: ResolvedResource, userId: string, input: PermissionInput,
    principal: "member" | "credential",
  ): Promise<boolean> {
    const { orgId, rootType, rootId } = root;
    const grant = await source.findForResource(orgId, userId, rootType, rootId);
    if (grant && grantPermits(grant.permissions, input)) return true;
    if (input.resourceId !== "*" || input.resourceType !== "project") return false;
    if (grant?.permissions.includes("create")) {
      // Only the credential receives an exact project grant in the insert transaction.
      const canCreate = input.projectCreate === true || (input.projectCreate === "and-deploy" && principal === "credential");
      if (input.action === "write" && canCreate) return true;
      if (input.action === "read" && input.scope !== "all") return true;
    }
    if (input.action === "read" && input.scope === "filtered-project-list") {
      const grants = await source.listByMember?.(orgId, userId);
      return grants?.some(g => g.resourceType === "project" && g.resourceId !== "*" && grantPermits(g.permissions, input)) ?? false;
    }
    return false;
  }

  /** Internal compatibility helper. The caller must already have verified resource ownership. */
  async function checkPermission(
    userId: string,
    organizationId: string,
    input: PermissionInput,
    opts?: PermissionOptions,
  ): Promise<boolean> {
    const member = await repos.member.find(organizationId, userId);
    return member ? allowsMember(member, userId, organizationId, input, opts) : false;
  }

  async function decision(ctx: ExecutionContext, input: PermissionInput, scopeOrg: string | null) {
    if (credentialExpired(ctx, now) || (ctx.credential?.readOnly && input.action !== "read"))
      return null;
    const target = await resolveTarget(input, scopeOrg);
    if (!target || !withinOrganizationScope(ctx, target.orgId)) return null;
    const org = target.orgId;
    const member = await repos.member.find(org, ctx.userId);
    if (!member) return null;
    const opts = ctx.tokenScope
      ? { roleOverride: "restricted" as const, grants: deps.grantSourceFor(ctx) }
      : undefined;
    const allowed = await allowsMember(member, ctx.userId, org, input, opts, ctx, target.root);
    return { org, member, allowed };
  }

  /**
   * Consume the already resolved organization for collections/singletons; detail
   * checks resolve resource ownership again. This never reads HTTP headers and
   * is also the safe check for grant minting and background application work.
   */
  async function checkPermissionOnResource(
    ctx: ExecutionContext,
    input: PermissionInput,
  ): Promise<boolean> {
    return (await decision(ctx, input, ctx.organizationId))?.allowed ?? false;
  }

  /** Return a new authorized context. No request mutation, ambient tenant, or cached role. */
  async function authorize(
    ctx: ExecutionContext,
    input: PermissionInput,
    scopeOrg: string | null = ctx.organizationId,
  ): Promise<ExecutionContext> {
    if (credentialExpired(ctx, now)) throw new UnauthorizedError("Identity has expired");
    if (ctx.credential?.readOnly && input.action !== "read") {
      throw new AppError("This access token is read-only", 403, "TOKEN_READ_ONLY");
    }
    const resolved = await decision(ctx, input, scopeOrg);
    if (!resolved?.allowed) {
      // Explain the selected workspace's billing gate only to signed-in users.
      // Native SDK, token and background callers keep the opaque denial.
      if (
        resolved && membershipRole(resolved.member) &&
        input.resourceType === "billing" && input.resourceId === "*" &&
        isUserSession(ctx)
      ) {
        throw new AppError(
          "This action requires billing access. Ask the workspace owner to complete it.",
          403,
          "BILLING_ACCESS_REQUIRED",
        );
      }
      throw new NotFoundError(input.resourceType, input.resourceId);
    }
    // Diagnostics only: authorization still returns its explicit immutable scope.
    enrichErrorContext({ organizationId: resolved.org, userId: ctx.userId,
      resourceType: input.resourceType, resourceId: input.resourceId });
    return freezeContext({
      ...ctx,
      organizationId: resolved.org,
      membershipId: resolved.member.id,
      role: ctx.tokenScope ? "restricted" : membershipRole(resolved.member)!,
    });
  }

  /** Resolve a verified host identity to a fixed tenant. No caller-provided role is accepted. */
  async function resolveScope(
    identity: VerifiedIdentity,
    organizationId: string,
  ): Promise<ExecutionContext> {
    if (!identity?.user?.id || !identity.sessionId || credentialExpired(identity, now))
      throw new UnauthorizedError("Invalid or expired identity");
    if (identity.tokenScope && !identity.tokenScope.tokenId)
      throw new UnauthorizedError("Invalid scoped credential");
    if (identity.tokenScope && !identity.credential?.organizationId) {
      throw new AppError(
        "Scoped credentials must be bound to an organization",
        403,
        "TOKEN_ORG_UNBOUND",
      );
    }
    if (
      identity.credential?.organizationId &&
      identity.credential.organizationId !== organizationId
    ) {
      throw new AppError(
        "This access token is scoped to a different organization",
        403,
        "TOKEN_ORG_SCOPE",
      );
    }
    const member = await repos.member.find(organizationId, identity.user.id);
    if (!member || !membershipRole(member)) throw new NotFoundError("organization", organizationId);
    return freezeContext({
      userId: identity.user.id,
      user: identity.user,
      organizationId,
      role: identity.tokenScope ? "restricted" : membershipRole(member)!,
      membershipId: member.id,
      sessionId: identity.sessionId,
      sessionKind: identity.sessionKind ?? "native",
      principalKind: identity.principalKind,
      tokenScope: identity.tokenScope,
      credential: identity.credential,
      scopeMode: "fixed",
      clientIp: null,
      userAgent: "openship-sdk/native",
      traceId: randomUUID(),
      source: "api",
    });
  }

  return Object.freeze({ checkPermission, checkPermissionOnResource, authorize, resolveScope });
}

export type Authorization = ReturnType<typeof createAuthorization>;
