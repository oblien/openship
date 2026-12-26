/**
 * Tag-based route permission system — the single source of truth for
 * "user × resource × action".
 *
 * Every route declares a tag of the form:
 *   <root>:<action>                       e.g. "project:read"
 *   <root>:<subresource>:<action>         e.g. "project:service:edit"
 *   <root>:<subresource>:list             e.g. "project:deployment:list"
 *
 * The middleware:
 *   1. Parses the tag → resource type + action + scope (single vs list)
 *   2. Resolves the resource id from URL params (idParam map, conventional)
 *   3. For sub-resource tags: verifies the child belongs to the named parent
 *      (e.g. service.project_id === :id from the URL)
 *   4. Calls permission.assert(getRequestContext(c), ...) — which loads the resource, reads its
 *      org_id, checks member(userId, org_id), and applies role/grants
 *
 * No bypass:
 *   - The secureRouter wrapper requires a tag (or explicit publicRoute) for
 *     every route declaration. TypeScript enforces it at compile time.
 *   - The boot-time scanner walks the route registry and refuses to start
 *     the server if any registered route lacks a spec.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { Context, Next, MiddlewareHandler } from "hono";
import type { TSchema } from "@sinclair/typebox";
import { GIT_PROVIDERS, gitProviderForRoot, NotFoundError, capabilityFor, capabilityRoot, normalizeRepoPath } from "@repo/core";
import { permission, ORG_SINGLETON_RESOURCES, isCheckedResourceType, type CheckedResourceType } from "./permission";
import { getRequestContext } from "./request-context";
import type { Permission as Action } from "@repo/db";
import { repos } from "@repo/db";
import { audit, auditContextFrom } from "./audit";
import { resolveTrustedCallSource } from "./call-source";
import { errorStatus } from "../middleware/error-handler";
import type { RequestContext } from "./request-context";
import { getGitProvider } from "@repo/platform/engine/modules/git/provider";
import type { GitSourceTier } from "@repo/platform/engine/modules/git/capabilities";
import type { PolicyId } from "./rate-limit/policies";
import { resolveResourceAuthority, type CloudResourceType } from "@repo/platform/engine/lib/cloud/resource-authority";
import { assertCloudProxyScope } from "@repo/platform/engine/lib/cloud/scope";

/* ------------------------------------------------------------------ */
/*  Tag types                                                          */
/* ------------------------------------------------------------------ */

/**
 * Tag grammar:
 *   simple:  <resource>:<action>          → operates on one resource by id
 *   nested:  <root>:<sub>:<action>        → operates on a sub-resource;
 *                                           parent id verified from URL too
 *   list:    <resource>:list              → list-on-collection (org-scoped)
 *   nested-list: <root>:<sub>:list        → list sub-resources for a parent
 *
 * Actions:
 *   read   → GET
 *   write  → POST/PUT/PATCH on an existing resource (or create on a list)
 *   admin  → DELETE / destructive
 *   list   → GET on a collection (org-scoped, no specific resource)
 *
 * Examples:
 *   "project:read"                  — GET /projects/:id
 *   "project:write"                 — PATCH /projects/:id
 *   "project:admin"                 — DELETE /projects/:id
 *   "project:list"                  — GET /projects
 *   "project:service:read"          — GET /projects/:id/services/:serviceId
 *   "project:service:write"         — PATCH /projects/:id/services/:serviceId
 *   "project:service:admin"         — DELETE /projects/:id/services/:serviceId
 *   "project:service:list"          — GET /projects/:id/services
 *   "project:deployment:list"       — GET /projects/:id/deployments
 *   "deployment:read"               — GET /deployments/:id (standalone, no parent)
 *   "backup_destination:run:write"  — POST /backup-destinations/:id/runs
 *   "billing:read"                  — GET /billing (org-singleton)
 *   "audit:read"                    — GET /audit (org-singleton)
 */
export type PermissionTag = string; // keep wide; the parser validates structurally

/**
 * Resource → URL param-name convention. The middleware reads the id from
 * `c.req.param(paramName)`. Overridable per route.
 */
export const DEFAULT_ID_PARAMS: Readonly<Record<string, string>> = {
  project: "id",
  deployment: "id",
  domain: "id",
  service: "serviceId",
  server: "id",
  mail_server: "id",
  backup_destination: "id",
  backup_policy: "policyId",
  backup_run: "runId",
  backup_restore: "restoreId",
  env_var: "envVarId",
  build_session: "buildId",
};

const ROOT_RESOURCES = new Set<string>([
  "project",
  "deployment",
  "server",
  "mail_server",
  "mail_sender",
  "backup_destination",
  "billing",
  "audit",
  "analytics",
  ...GIT_PROVIDERS.map(({ grantTypes }) => grantTypes.root),
  "git",
  "permissions",
  "domain",
  "settings",
  "job",
  "terminal",
  "cloud",
  "notifications",
  "updates",
]);

/**
 * Re-exported from ./permission, which is where this policy now lives so the
 * restricted arm of `checkPermission` can honor org-singleton grants without
 * importing this module (that would cycle). Kept exported here for the existing
 * importers (mcp-tools.ts).
 */
export { ORG_SINGLETON_RESOURCES };

/**
 * Resources that are normally per-row but ALSO support org-level bulk
 * operations on the same path prefix (e.g. POST /domains/renew-all
 * lives next to POST /domains/:id/verify). When the request URL lacks
 * the resource-id param, the middleware falls back to "*" scope. The
 * controller is still responsible for performing org-wide reasoning
 * safely (no implicit cross-tenant access).
 */
export const CONDITIONAL_SINGLETON_RESOURCES: ReadonlySet<string> = new Set([
  "domain",
  "mail_server",
]);

const VALID_ACTIONS = new Set(["read", "write", "admin", "list"]);

export interface ParsedTag {
  raw: string;
  /** First segment of the tag (e.g. "project" in "project:service:edit"). */
  root: CheckedResourceType;
  /** Last NON-action segment — the actual resource being acted on. Equals root for simple tags. */
  leaf: CheckedResourceType;
  /** "read" | "write" | "admin" | "list" */
  action: Action | "list";
  /** True if it's a list/collection scope; false if a specific resource id is expected. */
  isList: boolean;
}

export function parsePermissionTag(tag: PermissionTag): ParsedTag {
  const parts = tag.split(":").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) {
    throw new Error(
      `Invalid permission tag "${tag}" — must be at least <resource>:<action>`,
    );
  }
  const action = parts[parts.length - 1];
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(
      `Invalid action "${action}" in tag "${tag}" — must be read|write|admin|list`,
    );
  }
  const root = parts[0];
  if (!ROOT_RESOURCES.has(root)) {
    throw new Error(
      `Invalid root resource "${root}" in tag "${tag}" — must be one of ${[...ROOT_RESOURCES].join("|")}`,
    );
  }
  const resourceSegments = parts.slice(0, -1);
  const leaf = resourceSegments[resourceSegments.length - 1];
  if (!isCheckedResourceType(leaf)) {
    throw new Error(`Invalid resource "${leaf}" in tag "${tag}"`);
  }

  return {
    raw: tag,
    root: root as CheckedResourceType,
    leaf,
    action: action as Action | "list",
    isList: action === "list",
  };
}

/* ------------------------------------------------------------------ */
/*  Parent-chain assertion (for nested tags like project:service:X)    */
/* ------------------------------------------------------------------ */

async function assertParentChain(
  parsed: ParsedTag,
  parentId: string,
  childId: string,
): Promise<void> {
  // We verify the CHILD belongs to the named PARENT. This prevents URL
  // confusion attacks where /projects/A/services/B is accepted when
  // service B actually belongs to project C.
  const parent = parsed.root;
  const child = parsed.leaf;

  // service belongs to project via service.project_id
  if (parent === "project" && child === "service") {
    const s = await repos.service.findById(childId);
    if (!s || s.projectId !== parentId) {
      throw new NotFoundError("service", childId);
    }
    return;
  }
  if (parent === "project" && child === "deployment") {
    const d = await repos.deployment.findById(childId);
    if (!d || d.projectId !== parentId) {
      throw new NotFoundError("deployment", childId);
    }
    return;
  }
  if (parent === "project" && child === "domain") {
    const d = await repos.domain.findById(childId);
    if (!d || d.projectId !== parentId) {
      throw new NotFoundError("domain", childId);
    }
    return;
  }
  // backup_destination → backup_policy / backup_run / backup_restore
  if (parent === "backup_destination" && child === "backup_policy") {
    const p = await repos.backupPolicy.findById(childId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "api/lib/route-permission"); return null; });
    if (!p || p.destinationId !== parentId) {
      throw new NotFoundError("backup_policy", childId);
    }
    return;
  }
  if (parent === "backup_destination" && child === "backup_run") {
    const r = await repos.backupRun.findById(childId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "api/lib/route-permission"); return null; });
    if (!r || r.destinationId !== parentId) {
      throw new NotFoundError("backup_run", childId);
    }
    return;
  }
  if (parent === "backup_destination" && child === "backup_restore") {
    const r = await repos.backupRestore.findById(childId).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "api/lib/route-permission"); return null; });
    if (!r || r.destinationId !== parentId) {
      throw new NotFoundError("backup_restore", childId);
    }
    return;
  }
  // HIGH F8: any unenumerated (parent, child) pair MUST hard-fail.
  // Silently no-op'ing would skip the cross-parent confusion check and
  // let /projects/A/services/B-belonging-to-project-C slip through.
  // Throw NotFoundError so the leaf id is the value disclosed (IDOR-
  // safe) and so the next maintainer adding a new nested tag is forced
  // to enumerate the pair here.
  throw new NotFoundError(child, childId);
}

/* ------------------------------------------------------------------ */
/*  Spec types                                                         */
/* ------------------------------------------------------------------ */

/**
 * Rate-limit policy id — see `lib/rate-limit/policies.ts`. Routes that
 * omit `rateLimit` fall through to the default global limiter
 * (`default-anon` for public routes, `default-authed` for permission-
 * tagged routes). Override when a route warrants tighter or looser
 * limits than the default.
 */
export type RateLimitPolicyId = PolicyId;

/**
 * MCP exposure for a route. Presence of this block is the MCP allowlist:
 * routes without `mcp` are never exposed as tools (see modules/mcp/mcp-tools).
 * Co-locating it with the route keeps the description next to the handler
 * instead of in a detached map.
 */
export interface McpRouteMeta {
  /** Agent-facing tool description. */
  description: string;
  /** Override the inferred hint for actions such as destructive migration cutover. */
  destructive?: boolean;
  /** Whether this tool may interact with external systems; defaults to true. */
  openWorld?: boolean;
}

export interface PermissionSpec {
  /** The tag describing what action is being performed. */
  tag: PermissionTag;
  /** Explicit target for operations such as a domain preview on a server.
   * Defaults to the tag's root; never inferred from unrelated request fields. */
  cloudResource?: CloudResourceType;
  /** Require a local organization admin when forwarding as the linked Cloud owner. */
  cloudProxyRequiresOrganizationAdmin?: true;
  /**
   * Source-access tier for a GitHub route that touches repository CONTENT.
   *
   * A repo grant is metadata-only by default: `github:read` on a repo authorises
   * deploying it, reading branches, and detecting its stack, but NOT crawling it.
   * Any route that serves file bytes or directory entries MUST declare this, or a
   * deploy-only token would read content it was never granted.
   *
   * One declaration, two behaviours — the same doctrine as `tag`:
   *   - `requirePermission` enforces the tier per call (below)
   *   - `mcp-tools.ts` hides the tool from a principal without the capability
   *
   * `test/lib/github-source-tier.test.ts` is the ratchet: add a content-serving
   * github route without a tier and it fails.
   */
  source?: GitSourceTier;
  /**
   * Per-route rate-limit policy. When set, the rate-limit middleware
   * uses this policy instead of `default-authed`. See
   * `lib/rate-limit/policies.ts` for the catalog.
   */
  rateLimit?: RateLimitPolicyId;
  /**
   * URL param name → resource type map. Used to extract resource ids.
   * Defaults follow `DEFAULT_ID_PARAMS` per leaf resource type. Override
   * when your route uses a non-standard param name.
   */
  ids?: Partial<Record<string, string>>;
  /** Read the leaf resource ID from this query field when the route has no path ID. */
  queryResourceId?: string;
  /**
   * Opt out of the route-scanner's "mutation method must use write/admin"
   * check. Set true ONLY when the handler is genuinely side-effect-free
   * but uses POST/PUT/PATCH to carry a body (e.g. DNS preview probes).
   * The permission requirement still applies — readOnly is a static-
   * check waiver, not a runtime permission relaxation.
   */
  readOnly?: boolean;
  /**
   * Skip the auto-injected `authMiddleware`. Defaults to false — i.e.
   * every permission-tagged route gets `authMiddleware` mounted before
   * the permission check, because permission checks need a user in
   * context to mean anything.
   *
   * Set true when the route handles its own auth (e.g. `internalAuth`
   * for Electron↔API trusted-token endpoints). The handlers array
   * must then include the alternate auth middleware before the
   * controller.
   */
  skipAuth?: boolean;
  /**
   * Route operates on the collection rather than a specific resource:
   * org scope comes from the request (X-Organization-Id header or
   * session default), no :id is required. Use for create/bulk
   * endpoints whose action is write/admin (e.g. POST /deployments,
   * POST /deployments/prepare, POST /projects, POST /projects/scan).
   *
   * For action=list this is already the default behaviour — do NOT
   * set `collection: true` on list routes.
   *
   * The safety property of the :id requirement is preserved on every
   * per-resource route that doesn't opt in: forgetting to add the
   * flag is a 400, not a silent fall-through to org-singleton scope.
   */
  collection?: boolean;
  /** Marks the dedicated project-create route. Lets the "own projects" token
   *  scope allow creation here without allowing other collection-write project
   *  routes (ensure/scan/import) that can reference existing projects. */
  projectCreate?: boolean;
  /** This project list filters each row by project read permission before it returns rows or counts. */
  filteredProjectList?: true;
  /**
   * The route's BODY names the project it acts on (a required `projectId`), and
   * its handler already asserts `{project, body.projectId, <action>}` itself.
   * Skips the collection-level `{leaf,"*"}` pre-check here and lets that handler
   * assert be the authority.
   *
   * Why this exists: `resourceId: "*"` is unsatisfiable for a `restricted`
   * principal (`permission.ts` denies every wildcard except the project-create
   * pair), so the pre-check wasn't a second line of defence for scoped tokens —
   * it was the ONLY line, and it rejected them before the precise per-project
   * check could pass. A token granted a project could not deploy that project.
   * For owner/admin/member nothing changes: both checks resolve to the same
   * `roleAllowsResourceType` answer.
   *
   * Only set this where BOTH hold, or the route loses its gate entirely:
   *   1. `body` declares `projectId` as REQUIRED — the auto-wired validator runs
   *      right after this middleware, so a missing id is a 400 before the handler.
   *   2. The handler asserts on that id before doing any work.
   * Use `"query"` for GET collections: this middleware requires and authorizes
   * the `projectId` query parameter itself before the handler runs.
   * `"optional-query"` also permits an org-wide list without a projectId, using
   * the existing wildcard authority; a project grant never authorizes that list.
   */
  collectionProject?: boolean | "query" | "optional-query";
  /** The shared application operation emits this mutation's audit event for every transport. */
  auditHandledByOperation?: boolean;
  /**
   * This adapter delegates every call to a shared authorized operation. Use for
   * body/session-derived targets, where a wildcard pre-check would reject an
   * otherwise valid exact resource grant. Authentication and request validation
   * remain HTTP middleware; the operation resolves and authorizes the target.
   * A successful adapter must apply its returned operation context.
   */
  authorizationHandledByOperation?: boolean;
  /** Resolve current account claims at authentication time, bypassing the session cookie cache. */
  freshSession?: true;
  /** Whole-instance authority, independent of workspace grants. Enforced by the
   * shared instance policy and used to filter the MCP catalog. */
  instanceAdmin?: true;
  /**
   * Restrict this route to self-hosted instances. The secure router mounts the
   * `localOnly` middleware ahead of auth, so a request in CLOUD_MODE gets a 404
   * before any handler runs. Declarative replacement for an inline
   * `assertNotCloud(c)` guard — it also surfaces the self-hosted-only fact right
   * in the route table. An inline guard may still be kept as deliberate
   * defense-in-depth.
   */
  localOnly?: boolean;
  /** Opt this route into the MCP tool surface. See {@link McpRouteMeta}. */
  mcp?: McpRouteMeta;
  /** Why this HTTP endpoint is intentionally not an MCP tool (checked by docs:check). */
  mcpExcluded?: string;
  /**
   * Decoded query parameters advertised to MCP clients. Reuse the operation's
   * input schema; the HTTP adapter still parses strings and the shared operation
   * validates them. This is not a second HTTP query validator.
   */
  query?: TSchema;
  /**
   * TypeBox schema for the JSON request body. Declared ONCE here and consumed
   * in two places — no duplication:
   *   1. secureRouter auto-mounts `tbValidator("json", body)` ahead of the
   *      handlers (so every body-carrying route validates by construction).
   *   2. The MCP layer emits it verbatim as the tool's `body` params (TypeBox
   *      *is* JSON Schema, so there's no second contract to keep in sync).
   */
  body?: TSchema;
  /** The shared operation validates this same schema. Keeps its optional-input
   * semantics (including an empty JSON body) and MCP metadata in one contract. */
  bodyValidatedByOperation?: boolean;
}

export interface PublicSpec {
  /** Marks a route as intentionally unauthenticated. */
  public: true;
  /** Free-text justification (CRON, webhook, healthcheck, etc.). */
  reason: string;
  /**
   * Per-route rate-limit policy. When omitted, the route gets
   * `default-anon` (per-IP, conservative). Webhook ingress should use
   * `"webhook-ingress"`; auth endpoints should use `"auth-tight"`.
   */
  rateLimit?: RateLimitPolicyId;
  /** Restrict this route to self-hosted instances (404 in CLOUD_MODE). See
   *  the same field on {@link PermissionSpec}. */
  localOnly?: boolean;
}

export type RouteSpec = PermissionSpec | PublicSpec;

export function isPublicSpec(spec: RouteSpec): spec is PublicSpec {
  return (spec as PublicSpec).public === true;
}

/* ------------------------------------------------------------------ */
/*  GitHub grant-width resolution                                      */
/* ------------------------------------------------------------------ */

/**
 * GitHub read/list routes whose URL names a repo owner.
 *
 * GitHub is granted at three widths — org-wide `github` (resourceId "*"),
 * per-account `github_installation` (the owner login), and per-repo
 * `github_repository` ("owner/repo"). `modules/github/github-access.ts` is
 * the resolver for all three, and mcp-tools.ts already documents it as the
 * call-time authority.
 *
 * Without this branch these routes fall through to the isList /
 * ORG_SINGLETON_RESOURCES paths, which assert
 * `{resourceType:"github", resourceId:"*"}`. For a restricted principal that
 * check can never pass at ANY width: `resolveResourceOrg` sends "github" to
 * `loadRootOrgId`, which has no "github" case and returns null, so
 * `checkPermission` denies regardless of the grant held. Meanwhile
 * `filterToolsForPrincipal` advertises these tools to any holder of a
 * github-family grant (GITHUB_GRANT_FAMILY in mcp-tools.ts). Net effect
 * before this fix: every GitHub MCP tool was listed and then failed with the
 * tell-tale `github '*' not found`.
 *
 * Deliberately limited to read/list. Write/admin GitHub routes (create or
 * delete repo, disconnect, instance-token) use their existing route or shared
 * operation authority; this helper does not authorize them.
 *
 * Be precise about what that org-wide check buys, because it is easy to misread as
 * a defense it is not: it is strict only for a RESTRICTED principal (a scoped
 * token), which needs an all-GitHub grant to pass. For a session-authenticated
 * owner/admin it is satisfied by broad membership authority. Ordinary members
 * cannot satisfy an admin action. Per-repo read/write authority still belongs
 * to `github-access.ts` at the token funnel and mutating service helpers; an
 * org-wide tag never substitutes for that repository-specific check.
 * Paramless GitHub routes (/home, /status, /repos) also stay on the org-wide
 * path: `filterToolsForPrincipal` already hides them from a scoped token via
 * `perm.wildcard`, and their handlers narrow results through
 * filterAllowedRepos / filterAllowedAccounts.
 *
 * Exported for the regression test that pins this invariant.
 */
export function repositoryReadTarget(
  parsed: ParsedTag,
  c: Context,
): { provider: string; owner: string; repo: string | null; key: string } | null {
  const provider = gitProviderForRoot(parsed.leaf);
  if (!provider) return null;
  if (parsed.action !== "read" && parsed.action !== "list") return null;
  // ":owner" on /repos/:owner/:repo…, ":org" on /orgs/:org/repos.
  const owner = c.req.param("owner") ?? c.req.param("org");
  if (!owner) return null;
  const repo = c.req.param("repo") ?? null;
  return { provider: provider.id, owner, repo, key: repo ? `${owner}/${repo}` : owner };
}

/* ------------------------------------------------------------------ */
/*  Middleware factory                                                 */
/* ------------------------------------------------------------------ */

/** The capability a child collection check on its parent also accepts, if the child defines one. */
function withCapability(root: string, leaf: string, action: Action) {
  const capability = capabilityFor(leaf, action);
  return capability && capabilityRoot(capability) === root ? { capability } : {};
}

/**
 * Build the Hono middleware that enforces a permission tag AND emits an
 * audit_event after a successful mutation.
 *
 * The tag is the operation identifier — it's both the permission decision
 * key AND the audit event_type. One declaration, both behaviors:
 *
 *   r.delete("/:id", { tag: "project:admin" }, ctrl.remove);
 *                            │
 *                            ├──► permission check (before handler)
 *                            └──► audit_event(tag, user, org, resource) after success
 *
 * Used internally by `secureRouter`. Direct use is allowed but the
 * scanner won't verify the route was actually mounted with this — prefer
 * the wrapper so coverage is guaranteed.
 */
export function requirePermission(spec: PermissionSpec): MiddlewareHandler {
  const parsed = parsePermissionTag(spec.tag);
  const idsMap = spec.ids ?? {};

  const enforce = async (c: Context, next: Next) => {
    let leafId: string | undefined;

    const repoTarget = repositoryReadTarget(parsed, c);

    if (spec.authorizationHandledByOperation) {
      // The operation receives the authenticated context and performs the same
      // target authorization as a native call, before invoking retained services.
      leafId = "*";
    } else if (repoTarget) {
      // Authorize against the caller's ACTUAL GitHub grant width instead of
      // the unsatisfiable {github,"*"} singleton check — see repositoryReadTarget.
      // `canUseGitHubRepo` gates membership itself and short-circuits to allow
      // for a non-scoped owner, so relative to the old path this narrows
      // (an ungranted member is now stopped at the gate rather than opaquely
      // downstream in tokenFor) and never widens.
      const { access } = getGitProvider(repoTarget.provider);
      const allowed = await access.canUse(
        getRequestContext(c),
        { owner: repoTarget.owner, repo: repoTarget.repo },
        parsed.action === "list" ? "list" : "read",
      );
      // NotFoundError over 403 to match the IDOR-safe convention used
      // throughout this middleware — and it names the repo actually
      // requested rather than a bare "*".
      if (!allowed) throw new NotFoundError(repoTarget.provider, repoTarget.key);

      // Second gate: may they reach this SURFACE of the repo? Passing the check
      // above only means "may use this repo at all" (deploy, branches, detect).
      // Content is separately granted and path-scoped.
      if (spec.source) {
        // `?file=` on the single-file route, `?path=` on the tree route; absent
        // means the repo root, which is what /files with no path lists.
        const rawPath = c.req.query("file") ?? c.req.query("path") ?? "";

        // Normalise HERE, once, and publish the result — so the string we
        // authorise is byte-identical to the one the handler goes on to fetch.
        // Handlers used to re-read the raw query param, which meant the check and
        // the read operated on different strings ("src/./a.ts" was authorised as
        // "src/a.ts"). They resolve to the same object today, so this was not
        // exploitable — but "check one string, use another" is one refactor of
        // normalizeRepoPath away from being a real bypass, and it costs nothing
        // to make them the same value.
        //
        // null ⇒ traversal / NUL / backslash / over-length: refuse, never resolve.
        const path = normalizeRepoPath(rawPath);
        if (path === null) {
          throw new NotFoundError(repoTarget.provider, `${repoTarget.key}/${rawPath}`);
        }

        const { ok, readPaths } = await access.checkSource(
          getRequestContext(c),
          { owner: repoTarget.owner, repo: repoTarget.repo },
          spec.source,
          path,
        );
        if (!ok) {
          // Name the path, not just the repo — the caller may legitimately hold
          // the repo and only be missing this subtree.
          throw new NotFoundError(repoTarget.provider, path ? `${repoTarget.key}/${path}` : repoTarget.key);
        }
        // Hand the allow-list to the handler so a tree listing can filter its
        // entries without resolving the grant a second time, and the authorised
        // path so it never re-derives one.
        c.set("sourceReadPaths", readPaths);
        c.set("sourcePath", path);
      }

      leafId = repoTarget.key;
    } else if (spec.collectionProject) {
      if (spec.collectionProject === "query" || spec.collectionProject === "optional-query") {
        // GET collections carry the same explicit project scope in the query.
        // Enforce it here; a missing id must never become a wildcard list.
        const projectId = c.req.query("projectId");
        if ((projectId !== undefined && !projectId.trim()) ||
            (projectId === undefined && spec.collectionProject === "query"))
          return c.json({ error: "projectId query parameter required" }, 400);
        const action = parsed.isList ? "read" : parsed.action as Action;
        await permission.assert(getRequestContext(c), projectId ? {
          resourceType: "project", resourceId: projectId, action,
          ...withCapability("project", parsed.leaf, action),
        } : {
          resourceType: parsed.leaf, resourceId: "*", action, scope: "list",
        });
      }
      // A body names the target project and the handler asserts on it — see
      // PermissionSpec.collectionProject for why the `"*"` pre-check is skipped
      // rather than kept as belt-and-braces. `leafId` stays "*" so the audit
      // record below is byte-identical to the collection branch's.
      leafId = "*";
    } else if (parsed.isList || (spec.collection && parsed.root !== parsed.leaf)) {
      if (parsed.root !== parsed.leaf) {
        // A nested collection belongs to the concrete parent named in the URL.
        // Authorizing `{service,"*"}` here made project-scoped tokens unable to
        // list that project's services or deployments even though they could
        // read every concrete child. The parent grant is the collection scope.
        const parentParamName =
          idsMap[parsed.root] ?? DEFAULT_ID_PARAMS[parsed.root] ?? "id";
        const parentId = c.req.param(parentParamName);
        if (!parentId) {
          return c.json(
            {
              error: `Missing route param :${parentParamName} required by tag "${spec.tag}"`,
            },
            400,
          );
        }
        const action = parsed.isList ? "read" : parsed.action as Action;
        await permission.assert(getRequestContext(c), {
          resourceType: parsed.root,
          resourceId: parentId,
          action,
          // A capability on the parent (`deployments:read`) also lists its children.
          ...withCapability(parsed.root, parsed.leaf, action),
        });
        leafId = "*";
      } else {
        // Top-level list scope — org from request (X-Organization-Id header or
        // session default). No specific resource id.
        await permission.assert(getRequestContext(c), {
          resourceType: parsed.leaf,
          resourceId: "*",
          action: "read",
          scope: spec.filteredProjectList ? "filtered-project-list" : "list",
        });
      }
    } else if (ORG_SINGLETON_RESOURCES.has(parsed.leaf as string)) {
      // Org-singleton resources (billing, settings, analytics, etc.) —
      // no resource id in the URL. Pass "*" so the permission resolver
      // derives the org from request scope.
      await permission.assert(getRequestContext(c), {
        resourceType: parsed.leaf,
        resourceId: "*",
        action: parsed.action as Action,
      });
      leafId = "*";
    } else if (spec.collection) {
      // Collection-scoped write/admin (e.g. POST /deployments, POST
      // /deployments/prepare). No :id in the URL; org scope comes from
      // the request (X-Organization-Id header or session default).
      // Same resolution path as list reads, just with the route's
      // declared action so role/grants still apply.
      await permission.assert(getRequestContext(c), {
        resourceType: parsed.leaf,
        resourceId: "*",
        action: parsed.action as Action,
        scope: "list",
        projectCreate: spec.projectCreate,
      });
      leafId = "*";
    } else {
      // Resolve the leaf resource's id from URL param. For resources
      // that support BOTH per-resource and org-level bulk operations
      // (e.g. /domains/:id/verify vs /domains/renew-all), fall back to
      // org-singleton scope when the URL has no param.
      const leafParamName =
        idsMap[parsed.leaf] ?? DEFAULT_ID_PARAMS[parsed.leaf] ?? "id";
      leafId = c.req.param(leafParamName) ?? (spec.queryResourceId ? c.req.query(spec.queryResourceId) : undefined);
      if (!leafId) {
        if (CONDITIONAL_SINGLETON_RESOURCES.has(parsed.leaf as string)) {
          await permission.assert(getRequestContext(c), {
            resourceType: parsed.leaf,
            resourceId: "*",
            action: parsed.action as Action,
          });
          leafId = "*";
          // Stash tag + skip the per-resource block below.
          c.set("routePermissionTag", spec.tag);
          c.set("routeResourceId", leafId);
          await next();
          return;
        }
        return c.json(
          {
            error: `Missing route param :${leafParamName} required by tag "${spec.tag}"`,
          },
          400,
        );
      }

      // If the tag has a parent (e.g. "project:service:edit") AND the URL
      // also carries the parent id, verify the child belongs to that
      // parent. If the URL only carries the leaf id (e.g. /services/:id),
      // the leaf-resource permission check below still enforces org
      // isolation by deriving the parent from the leaf row — the extra
      // assertion is only for URLs that explicitly claim a (parent, child)
      // pair so we catch /projects/A/services/B-belonging-to-project-C.
      let cloudParent = false;
      if (parsed.root !== parsed.leaf) {
        const parentParamName =
          idsMap[parsed.root] ?? DEFAULT_ID_PARAMS[parsed.root] ?? "id";
        const parentId = c.req.param(parentParamName);
        if (parentId) {
          cloudParent = parsed.root === "project" &&
            await resolveResourceAuthority("project", parentId, getRequestContext(c).organizationId) === "cloud";
          if (cloudParent) {
            // Cloud alone owns these child records. Gate the parent here; the
            // secure router forwards the complete parent/child path and Cloud
            // verifies membership there before running the same operation.
            assertCloudProxyScope(getRequestContext(c));
            await permission.assert(getRequestContext(c), {
              resourceType: "project", resourceId: parentId, action: parsed.action as Action,
            });
          } else await assertParentChain(parsed, parentId, leafId);
        }
      }

      // Run the permission check. Loads resource → reads its org_id →
      // checks member(userId, org_id) → applies role/grants.
      if (!cloudParent) {
        await permission.assert(getRequestContext(c), {
          resourceType: parsed.leaf,
          resourceId: leafId,
          action: parsed.action as Action,
        });
      }
    }

    // Stash the tag for downstream consumers (audit emitter, logging).
    c.set("routePermissionTag", spec.tag);
    if (leafId) c.set("routeResourceId", leafId);

    // Run the handler.
    await next();

    if (spec.authorizationHandledByOperation && c.res.status < 400 && !c.get("operationContextApplied"))
      throw new Error("An operation-authorized route did not apply its authorized context");

    // Audit token REST reads; only nonce-verified MCP reads use the tool-call emitter.
    // TODO: per-route auditOnRead flag for browser reads.
    const action = parsed.action;
    const principalKind = getRequestContext(c).principalKind;
    const isTokenPrincipal = principalKind === "pat" || principalKind === "oauth";
    const auditable =
      action === "write" ||
      action === "admin" ||
      (isTokenPrincipal &&
        (action === "read" || action === "list") &&
        parsed.root !== "audit" &&
        resolveTrustedCallSource(c) !== "mcp");
    // A cloud proxy may finish before reaching a migrated operation. Only skip
    // this emitter when that operation actually recorded this invocation.
    if ((!spec.auditHandledByOperation || !c.get("operationAuditRecorded")) && auditable) {
      const status = c.res.status;
      if (status >= 200 && status < 400) {
        // For CREATE flows, the handler stamps the new id via
        // `c.set("createdResourceId", id)` so the audit row carries it.
        // For UPDATE/DELETE, leafId from the URL is the target.
        const resourceId =
          (c.get("createdResourceId") as string | undefined) ?? leafId ?? "*";

        const orgId =
          (c.get("scopedOrganizationId") as string | undefined) ??
          permission.resolveRequestScopeOrg(c);

        if (orgId) {
          audit.recordAsync(auditContextFrom(c, orgId, getRequestContext(c).userId), {
            eventType: spec.tag,
            resourceType: parsed.leaf,
            resourceId,
            after: (c.get("auditAfter") as Record<string, unknown> | undefined) ?? null,
            before: (c.get("auditBefore") as Record<string, unknown> | undefined) ?? null,
          });
        }
      }
    }
  };

  return async (c: Context, next: Next) => {
    let res: Response | undefined;
    try {
      res = await enforce(c, next);
    } catch (err) {
      // A refusal from the permission check throws before the handler runs.
      recordRefusedTokenCall(c, parsed, errorStatus(err));
      throw err;
    }
    // Hono sets c.res from a returned response only after this middleware.
    const status = res ? res.status : c.res.status;
    if (status >= 400) recordRefusedTokenCall(c, parsed, status);
    return res;
  };
}

/**
 * A REST call made with a token that is refused or fails leaves an
 * `api.request` row, so an operator can see why an integration's call failed.
 * An MCP call has its own `mcp.tool_called` row. The row goes to the token's
 * own organization, never to one the request names: a refused caller could
 * otherwise write rows into another organization's audit feed.
 */
function recordRefusedTokenCall(c: Context, parsed: ParsedTag, status: number): void {
  const ctx = c.get("ctx" as never) as RequestContext | undefined;
  if (!ctx || (ctx.principalKind !== "pat" && ctx.principalKind !== "oauth")) return;
  if (resolveTrustedCallSource(c) === "mcp") return;
  const orgId = (c.get("scopedOrganizationId") as string | undefined) ?? ctx.organizationId;
  audit.recordAsync(auditContextFrom(c, orgId, ctx.userId), {
    eventType: "api.request",
    resourceType: parsed.leaf,
    resourceId: (c.get("routeResourceId") as string | undefined) ?? "*",
    after: { route: c.req.routePath, method: c.req.method, status },
  });
}

/**
 * Marker middleware for intentionally-public routes (CRON, webhooks,
 * healthchecks). The boot scanner allows these through without complaint
 * because the `reason` is logged at startup.
 */
export function publicRoute(spec: { reason: string }): MiddlewareHandler {
  const mw: MiddlewareHandler = async (_c, next) => next();
  publicMarkers.set(mw, { ...spec, public: true });
  return mw;
}

/* ------------------------------------------------------------------ */
/*  Registry — populated by secureRouter at route-mount time           */
/* ------------------------------------------------------------------ */

export interface RegisteredRoute {
  method: string;
  path: string;
  module: string;
  spec: RouteSpec;
}

const routeRegistry: RegisteredRoute[] = [];
const publicMarkers = new WeakMap<MiddlewareHandler, PublicSpec>();

export function registerRoute(entry: RegisteredRoute) {
  routeRegistry.push(entry);
}

export function getRouteRegistry(): readonly RegisteredRoute[] {
  return routeRegistry;
}

export function isPublicMiddleware(mw: MiddlewareHandler): boolean {
  return publicMarkers.has(mw);
}
