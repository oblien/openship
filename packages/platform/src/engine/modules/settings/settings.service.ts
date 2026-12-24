/**
 * Settings service - business logic for user platform preferences.
 *
 * Used by:
 *   - settings.controller.ts (HTTP layer)
 *   - build.service.ts (build strategy resolution)
 */

import { repos } from "@repo/db";
import { STACKS, type StackId, type StackDefinition } from "@repo/core";
import type { BuildStrategy, TransferMode, TransferCompression } from "@repo/adapters";
import { env } from "../../config/index";

export type BuildMode = "auto" | "server" | "local";

/**
 * A deploy target a user can pick as their DEFAULT — a real destination, so a
 * binding: a server row, or a cloud workspace.
 *
 * "local" is deliberately absent, even though `DeployTarget` (@repo/core) has it.
 * That value is not a destination: it is the *absence* of a binding, derived per
 * deploy from the project row (`workspaceId ? cloud : serverId ? server :
 * local`, see project.ts), and on a server-host the box already appears as its own
 * "This Server" row — so offering it was a second, dimmer name for a server that is
 * right there in the list, and picking it dropped that row's real address. Desktop
 * still resolves it, but derives it; nobody chooses it.
 *
 * A stored legacy "local" therefore reads back as null (getDeployDefaults) and is
 * rejected on write (400) — both through this one predicate.
 */
export type DefaultDeployTarget = "server" | "cloud";

const VALID_DEPLOY_TARGETS: DefaultDeployTarget[] = ["server", "cloud"];

export function isValidDefaultDeployTarget(value: unknown): value is DefaultDeployTarget {
  return typeof value === "string" && (VALID_DEPLOY_TARGETS as string[]).includes(value);
}

/**
 * Get the user's build mode preference (defaults to "auto" if no row exists)
 * @scope user
 */
export async function getBuildMode(userId: string): Promise<BuildMode> {
  const settings = await repos.settings.findByUser(userId);
  if (env.DEPLOY_MODE === "desktop" && settings?.buildMode === "local") return "server";
  return (settings?.buildMode as BuildMode) ?? "auto";
}

// ── Route strategy (edge → app upstream addressing) ──────────────────────────

/** How the edge reaches a deployed app's upstream.
 *   - "auto"          → resolved to loopback-port (the safe self-host default)
 *   - "loopback-port" → publish + route via a pinned `127.0.0.1:<hostPort>`
 *   - "container-ip"  → route via the container's bridge IP (advanced; zero-
 *                       downtime swaps, needs the edge on the docker bridge,
 *                       unsupported on Docker Desktop) */
export type RouteStrategyPref = "auto" | "loopback-port" | "container-ip";

const VALID_ROUTE_STRATEGIES: RouteStrategyPref[] = ["auto", "loopback-port", "container-ip"];

export function isValidRouteStrategy(value: unknown): value is RouteStrategyPref {
  return typeof value === "string" && (VALID_ROUTE_STRATEGIES as string[]).includes(value);
}

/**
 * The user's default route strategy (seeds new projects + the deploy wizard).
 * Unset/invalid → "auto". A per-project value still wins over this; the pure
 * `resolveRouteStrategy` in lib/upstream-url coerces the effective value to a
 * concrete strategy at each upstream-resolution site.
 * @scope user
 */
export async function getRouteStrategy(userId: string): Promise<RouteStrategyPref> {
  const settings = await repos.settings.findByUser(userId);
  return isValidRouteStrategy(settings?.routeStrategy) ? settings.routeStrategy : "auto";
}

/**
 * Has the user explicitly opted out of the gh-CLI fallback?
 * Used by github.auth.getUserStatus to honor a disconnect from cli mode.
 * @scope user
 */
export async function isGithubCliDisabled(userId: string): Promise<boolean> {
  const settings = await repos.settings.findByUser(userId);
  return settings?.githubCliDisabled ?? false;
}

/**
 * Flip the gh-CLI suppression flag. Inserts a row if the user has none yet.
 * @scope user
 */
export async function setGithubCliDisabled(userId: string, disabled: boolean): Promise<void> {
  const existing = await repos.settings.findByUser(userId);
  if (existing) {
    await repos.settings.update(userId, { githubCliDisabled: disabled });
    return;
  }
  const { randomBytes } = await import("node:crypto");
  await repos.settings.upsert({
    id: "us_" + randomBytes(12).toString("base64url"),
    userId,
    buildMode: "auto",
    githubCliDisabled: disabled,
  });
}

/**
 * Mark this user as the instance operator allowed to use the instance-wide git
 * identity (`ghCliOperatorOptedIn`).
 *
 * `tokenFor` gates the stored-credential branch on this flag, and nothing ever
 * SET it — it was read-only, so on a self-hosted install the flag stayed false
 * and the branch was unreachable unless GITHUB_AUTH_MODE=cli. Result: an operator
 * could paste a token, see "Connected", and still get "no App/PAT token is
 * available" on the next deploy.
 *
 * Connecting a credential inside Openship (device sign-in or pasted token) is the
 * explicit act this flag exists to record, so the connect handlers set it.
 * @scope user
 */
export async function setGhCliOperatorOptedIn(userId: string, optedIn: boolean): Promise<void> {
  const existing = await repos.settings.findByUser(userId);
  if (existing) {
    await repos.settings.update(userId, { ghCliOperatorOptedIn: optedIn });
    return;
  }
  const { randomBytes } = await import("node:crypto");
  await repos.settings.upsert({
    id: "us_" + randomBytes(12).toString("base64url"),
    userId,
    buildMode: "auto",
    ghCliOperatorOptedIn: optedIn,
  });
}

/**
 * Generic (per-operator, instance-wide) "forward my git identity to remote build
 * servers" preference — replaces the old per-deploy `forwardGitCredentials`
 * toggle. Read by the deploy pipeline to decide whether a server clone may
 * forward the local `gh` over the SSH tunnel. Defaults false.
 * @scope user
 */
export async function getForwardGitToServer(userId: string): Promise<boolean> {
  const settings = await repos.settings.findByUser(userId);
  return settings?.forwardGitToServer ?? false;
}

/** Flip the generic git-forward preference. Inserts a row if the user has none. @scope user */
export async function setForwardGitToServer(userId: string, enabled: boolean): Promise<void> {
  const existing = await repos.settings.findByUser(userId);
  if (existing) {
    await repos.settings.update(userId, { forwardGitToServer: enabled });
    return;
  }
  const { randomBytes } = await import("node:crypto");
  await repos.settings.upsert({
    id: "us_" + randomBytes(12).toString("base64url"),
    userId,
    buildMode: "auto",
    forwardGitToServer: enabled,
  });
}

/**
 * Resolve the user's default deploy target + server id.
 *
 * Returns nulls when the user has no preference yet. Callers in the dashboard
 * use this to seed the deploy picker; an explicit per-deploy choice still
 * wins and is never written back unless the user opts in.
 *
 * Note: server id is returned verbatim. The dashboard verifies it against the
 * current server list before honoring it - if the server has been deleted,
 * the stale default is silently ignored on the next deploy.
 * @scope user
 */
export async function getDeployDefaults(userId: string): Promise<{
  defaultDeployTarget: DefaultDeployTarget | null;
  defaultServerId: string | null;
}> {
  const settings = await repos.settings.findByUser(userId);
  const raw = settings?.defaultDeployTarget ?? null;
  return {
    defaultDeployTarget: isValidDefaultDeployTarget(raw) ? raw : null,
    defaultServerId: settings?.defaultServerId ?? null,
  };
}

/**
 * Resolve the effective build strategy for a deployment.
 *
 * The per-deploy value sent by the UI is the source of truth.
 * The global user preference is only used as an initial default
 * in the dashboard when preparing a new deploy - it should NOT
 * override an explicit per-deploy choice here.
 *
 * Priority chain:
 *   1. Explicit per-deploy value (always sent by the dashboard)
 *   2. deployTarget==="cloud" default → "server" (cloud builds belong
 *      in the cloud runtime so they get the right toolchain and don't
 *      burn host resources)
 *   3. Stack default (STACKS[framework].defaultBuildStrategy)
 *   4. Fallback: "server"
 */
export async function resolveStrategy(
  framework: string | undefined,
  explicit?: BuildStrategy,
  opts?: { deployTarget?: import("@repo/core").DeployTarget },
): Promise<BuildStrategy> {
  // Desktop must also use the target executor. Apply this before explicit
  // preferences and legacy snapshots, including when a target was inferred.
  if (env.CLOUD_MODE || env.DEPLOY_MODE === "desktop") return "server";
  if (opts?.deployTarget === "cluster") return "server";

  // 1. Per-deploy explicit value (source of truth)
  if (explicit) return explicit;

  // 2. Cloud deploy target with no explicit choice → build in the cloud
  //    workspace, not on the API host. Aligns the backend default with
  //    the dashboard's auto-flip behavior so non-UI callers (CI, API)
  //    get the same answer as the UI's first-deploy hint.
  if (opts?.deployTarget === "cloud") return "server";

  // 3. Stack default → 4. Fallback
  const stackId = framework as StackId;
  const stackDef: StackDefinition | undefined =
    stackId && stackId in STACKS
      ? (STACKS[stackId] as StackDefinition)
      : undefined;
  return stackDef?.defaultBuildStrategy ?? "server";
}

// ── Volume-transfer preference (migrations / server-to-server moves) ─────────

const VALID_TRANSFER_MODES: TransferMode[] = ["auto", "stream", "direct", "rsync"];
const VALID_TRANSFER_COMPRESSION: TransferCompression[] = ["auto", "zstd", "gzip", "none"];

export function isValidTransferMode(value: unknown): value is TransferMode {
  return typeof value === "string" && (VALID_TRANSFER_MODES as string[]).includes(value);
}
export function isValidTransferCompression(value: unknown): value is TransferCompression {
  return typeof value === "string" && (VALID_TRANSFER_COMPRESSION as string[]).includes(value);
}

/**
 * The user's default volume-transfer preference. Unset/invalid → "auto"
 * (topology-aware). A per-migration override still wins over this.
 * @scope user
 */
export async function getTransferPrefs(
  userId: string,
): Promise<{ transferMode: TransferMode; transferCompression: TransferCompression }> {
  const settings = await repos.settings.findByUser(userId);
  return {
    transferMode: isValidTransferMode(settings?.transferMode) ? settings.transferMode : "auto",
    transferCompression: isValidTransferCompression(settings?.transferCompression)
      ? settings.transferCompression
      : "auto",
  };
}
