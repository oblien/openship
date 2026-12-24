import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { repos } from "@repo/db";
import type { ResourceGrant } from "@repo/db";
import {
  type GitProviderDefinition,
  NO_SOURCE_ACCESS,
  WHOLE_REPO,
  entryVisible,
  grantsWholeRepo,
  hasOrganizationRole,
  matchesAny,
  scopeIsSubset,
  type ResolvedSourceAccess,
} from "@repo/core";
import type { ExecutionContext as RequestContext } from "@repo/platform";
import { credentialExpired, permitsAction, withinOrganizationScope } from "../../../authorization";
import { grantSourceFor, isScoped } from "../../lib/grant-source";

import type { GitAccessTarget, GitAccessOperation, GitSourceTier } from "./capabilities";
function permits(permissions: ResourceGrant["permissions"], op: GitAccessOperation) {
  return permitsAction(permissions, op === "list" ? "read" : op);
}

/** Git requires explicit grants for every non-owner. A scoped token must also
 * satisfy its own grants, even when issued by an owner. Keep the sets separate
 * so each can apply the most specific source rule independently. */
type GitGrantSets = "all" | "none" | [ResourceGrant[]] | [ResourceGrant[], ResourceGrant[]];

async function gitGrantSets(ctx: RequestContext): Promise<GitGrantSets> {
  const { organizationId, userId } = ctx;
  if (credentialExpired(ctx) || !withinOrganizationScope(ctx, organizationId)) return "none";
  const scoped = isScoped(ctx);
  if (!organizationId) return scoped ? "none" : "all";
  const member = await repos.member.find(organizationId, userId);
  if (!member) return "none";
  const owner = hasOrganizationRole(member, "owner");
  if (owner && !scoped) return "all";
  const grants = grantSourceFor(ctx).listByMember(organizationId, userId);
  if (owner || !scoped) return [await grants];
  return Promise.all([grants, repos.resourceGrant.listByMember(organizationId, userId)]);
}

/** Retain only patterns provably covered by both sets. Overlapping globs
 * without a provable subset are omitted, just as at token issuance. */
function sharedPaths(a: string[], b: string[]): string[] {
  if (scopeIsSubset(a, b)) return a;
  if (scopeIsSubset(b, a)) return b;
  return [...new Set([
    ...a.filter(path => scopeIsSubset([path], b)),
    ...b.filter(path => scopeIsSubset([path], a)),
  ])];
}

const fullSourceAccess: ResolvedSourceAccess = {
  readPaths: [WHOLE_REPO],
  writePaths: [WHOLE_REPO],
};

export function filterTreeEntries<T>(
  entries: T[],
  readPaths: readonly string[],
  keyOf: (item: T) => { path: string; isDirectory: boolean },
): T[] {
  if (readPaths.length === 0) return [];
  return entries.filter((item) => {
    const k = keyOf(item);
    return entryVisible(k.path, k.isDirectory, readPaths);
  });
}

export function createGitAccess(grantTypes: GitProviderDefinition["grantTypes"]) {
  // Build one index per grant set for both direct checks and picker lists.
  async function allowedTargets(ctx: RequestContext, op: GitAccessOperation) {
    if (op === "write" && ctx.credential?.readOnly) return () => false;
    const sets = await gitGrantSets(ctx);
    if (sets === "none") return () => false;
    if (sets === "all") return () => true;
    const scopes = sets.map(grants => {
      const owners = new Set<string>();
      const repositories = new Set<string>();
      for (const g of grants) {
        if (!permits(g.permissions, op)) continue;
        if (g.resourceType === grantTypes.root) return null; // Provider-wide.
        if (g.resourceType === grantTypes.namespace) owners.add(g.resourceId.toLowerCase());
        if (g.resourceType === grantTypes.repository) repositories.add(g.resourceId.toLowerCase());
      }
      return { owners, repositories };
    }).filter(scope => scope !== null);

    const allowsRepo = (owner: string, key: string) =>
      scopes.every(scope => scope.owners.has(owner) || scope.repositories.has(key));

    // A repo can make its account visible only if that same repo is allowed
    // by every grant set. Visibility does not confer account-wide authority.
    const reachable = new Set<string>();
    for (const scope of scopes) {
      for (const key of scope.repositories) {
        const owner = key.slice(0, key.lastIndexOf("/"));
        if (allowsRepo(owner, key)) reachable.add(owner);
      }
    }
    return (target: GitAccessTarget, level: "reach" | "authority" = "reach") => {
      const owner = target.owner.toLowerCase();
      if (target.repo) return allowsRepo(owner, `${owner}/${target.repo.toLowerCase()}`);
      return scopes.every(scope => scope.owners.has(owner)) || (level === "reach" && reachable.has(owner));
    };
  }

  async function canUse(
    ctx: RequestContext,
    target: GitAccessTarget,
    op: GitAccessOperation,
    opts?: { ownerLevel?: "reach" | "authority" },
  ): Promise<boolean> {
    try {
      const allowed = await allowedTargets(ctx, op);
      return allowed(target, opts?.ownerLevel);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/git/access");
      return false;
    }
  }

  function governingGrant(
    grants: readonly ResourceGrant[],
    target: GitAccessTarget,
  ): ResourceGrant | null {
    const ownerLc = target.owner.toLowerCase();
    const repoKey = target.repo ? `${ownerLc}/${target.repo.toLowerCase()}` : null;

    let repoGrant: ResourceGrant | null = null;
    let installationGrant: ResourceGrant | null = null;
    let allGrant: ResourceGrant | null = null;

    for (const g of grants) {
      if (g.resourceType === grantTypes.repository) {
        if (repoKey && g.resourceId.toLowerCase() === repoKey) repoGrant ??= g;
      } else if (g.resourceType === grantTypes.namespace) {
        if (g.resourceId.toLowerCase() === ownerLc) installationGrant ??= g;
      } else if (g.resourceType === grantTypes.root) {
        allGrant ??= g;
      }
    }
    return repoGrant ?? installationGrant ?? allGrant ?? null;
  }

  /**
   * Resolve the caller's effective source access for one repo.
   *
   * Returns the path allow-lists, never a boolean: the caller decides whether the
   * specific path it wants is inside them. Empty lists mean metadata-only, which is
   * the DEFAULT for a repo grant — holding `read` on a repo authorises using it
   * (deploy, branches, detect) but NOT crawling it.
   *
   * Fails CLOSED on any lookup error, like the rest of this module.
   */
  async function resolveSourceAccess(
    ctx: RequestContext,
    target: GitAccessTarget,
  ): Promise<ResolvedSourceAccess> {
    try {
      const sets = await gitGrantSets(ctx);
      if (sets === "none") return NO_SOURCE_ACCESS;
      let access = ctx.credential?.readOnly ? { readPaths: [WHOLE_REPO], writePaths: [] } : fullSourceAccess;
      if (sets === "all") return access;
      for (const grants of sets) {
        const grant = governingGrant(grants, target);
        if (!grant) return NO_SOURCE_ACCESS;
        // Paths alone never grant the corresponding read or write permission.
        access = {
          readPaths: permits(grant.permissions, "read")
            ? sharedPaths(grant.scope?.read?.paths ?? [], access.readPaths) : [],
          writePaths: permits(grant.permissions, "write")
            ? sharedPaths(grant.scope?.write?.paths ?? [], access.writePaths) : [],
        };
      }
      return access;
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/git/access");
      return NO_SOURCE_ACCESS;
    }
  }

  /*
   * There were per-path `canReadRepoPath` / `canWriteRepoPath` helpers here. They had
   * no production callers — every real check goes through `checkSourceTier` below,
   * which the route middleware calls — so they were a second implementation of the
   * same rule that only tests exercised, free to drift from the enforced one while
   * looking authoritative. `checkSourceTier` is the single authority; a per-path
   * check is `checkSourceTier(ctx, target, "content" | "write", path)`.
   */

  /**
   * May the caller LIST this directory, and which of its entries may they see?
   *
   * Listing is allowed whenever the directory could contain something granted, so a
   * path-restricted grant stays discoverable — with `read.paths = ["src/**"]`,
   * listing the root succeeds and returns `src/` alone. Blocking the root outright
   * would make the grant unusable; returning it unfiltered would leak every
   * top-level name.
   */
  async function canListRepoPath(
    ctx: RequestContext,
    target: GitAccessTarget,
    dir: string,
  ): Promise<{ allowed: boolean; readPaths: string[] }> {
    const { readPaths } = await resolveSourceAccess(ctx, target);
    if (readPaths.length === 0) return { allowed: false, readPaths };
    // `entryVisible` treats the dir itself as a directory: granted, or an ancestor
    // of something granted.
    return { allowed: entryVisible(dir, true, readPaths), readPaths };
  }

  /**
   * The source tier a route requires. Declared per route (see PermissionSpec.source)
   * so one declaration drives both enforcement and MCP advertisement.
   *
   *   content        read this exact path                — GET .../file
   *   content-tree   list this directory                 — GET .../files
   *   content-whole  needs UNRESTRICTED content          — GET .../clone-token
   *   write          write this exact path               — no endpoints yet
   *
   * `content-tree` is separate from `content` because the rules genuinely differ: a
   * caller scoped to `src/**` may LIST the root (to find `src/`) but may not READ a
   * file at the root. Collapsing them would either break discovery or leak names.
   */

  /**
   * Evaluate a route's source tier for one repo + path.
   *
   * Returns `readPaths` alongside the verdict so a `content-tree` handler can filter
   * the entries it lists without resolving the grant a second time.
   */
  async function checkSourceTier(
    ctx: RequestContext,
    target: GitAccessTarget,
    tier: GitSourceTier,
    path: string,
  ): Promise<{ ok: boolean; readPaths: string[] }> {
    const access = await resolveSourceAccess(ctx, target);
    switch (tier) {
      case "content":
        return { ok: matchesAny(path, access.readPaths), readPaths: access.readPaths };
      case "content-tree":
        return {
          ok: access.readPaths.length > 0 && entryVisible(path, true, access.readPaths),
          readPaths: access.readPaths,
        };
      case "content-whole":
        // A clone hands over every byte and cannot be filtered, so partial content
        // access must NOT satisfy this.
        return { ok: grantsWholeRepo(access.readPaths), readPaths: access.readPaths };
      case "write":
        return { ok: matchesAny(path, access.writePaths), readPaths: access.readPaths };
      default: {
        const _exhaustive: never = tier;
        return { ok: false, readPaths: [] };
      }
    }
  }

  async function filterAllowed<T>(
    ctx: RequestContext,
    list: T[],
    keyOf: (item: T) => GitAccessTarget,
  ): Promise<T[]> {
    try {
      const allowed = await allowedTargets(ctx, "list");
      return list.filter(item => allowed(keyOf(item)));
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/git/access");
      return [];
    }
  }

  function filterAllowedRepos<T>(
    ctx: RequestContext,
    list: T[],
    keyOf: (item: T) => { owner: string; repo: string },
  ) {
    return filterAllowed(ctx, list, keyOf);
  }

  function filterAllowedAccounts<T>(
    ctx: RequestContext,
    accounts: T[],
    loginOf: (item: T) => string,
  ) {
    return filterAllowed(ctx, accounts, item => ({ owner: loginOf(item) }));
  }

  return {
    canUse,
    source: resolveSourceAccess,
    checkSource: checkSourceTier,
    canListRepoPath,
    filterAllowedRepos,
    filterAllowedAccounts,
  };
}
