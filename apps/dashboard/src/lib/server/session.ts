import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import "server-only";
import { cache } from "react";
import { serverApi, ServerApiError } from "./api";
import type { AdvertisedAuthProvider } from "@/lib/auth-providers";

/**
 * Session and user types returned by Better Auth's `/api/auth/get-session`.
 */
export type Session = {
  id: string;
  userId: string;
  expiresAt: string;
  token: string;
  createdAt: string;
  updatedAt: string;
  ipAddress?: string;
  userAgent?: string;
  /**
   * The org the user is currently scoped to. The session.create.before
   * hook in apps/api/src/lib/auth.ts defaults this to the user's
   * deterministic personal org (`org_${userId}`) and Better Auth's
   * setActive endpoint updates it when the user explicitly chooses.
   * Optional in the type because some legacy / edge-case session rows
   * may not carry it through to the response shape.
   */
  activeOrganizationId?: string | null;
};

export type User = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  createdAt: string;
  updatedAt: string;
  role: string;
  autoProvisioned?: boolean;
};

export type SessionData = { session: Session; user: User };

/**
 * True when a logged-in user must pick an org before they can land on "/": no
 * active org resolved AND 2+ memberships. The (dashboard) layout redirects such
 * users to /select-organization; the (auth) layout (which hosts that page) uses
 * this SAME check to avoid bouncing them straight back to "/" — otherwise the
 * two layouts ping-pong forever (the infinite redirect).
 */
export async function needsOrgSelection(
  activeOrganizationId: string | null | undefined,
): Promise<boolean> {
  try {
    const res = await serverApi.get<{ data?: { id: string }[] } | { id: string }[] | null>(
      "auth/organization/list",
      { cache: "no-store" },
    );
    const orgs = !res ? [] : Array.isArray(res) ? res : (res.data ?? []);
    // Trust the active org only if it's an ACTUAL membership. A stale/foreign
    // active org (e.g. the zero-auth Local User's workspace carried over after
    // cloud-connect) must NOT count as resolved — otherwise the two layouts
    // disagree and loop, and the UI scopes to an org the user isn't in.
    if (activeOrganizationId && orgs.some((o) => o.id === activeOrganizationId)) return false;
    return orgs.length >= 2;
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "dashboard/lib/server/session");
    return false;
  }
}

/**
 * Get the current session from the API.
 *
 * Wrapped with `React.cache()` so multiple server components
 * calling `getSession()` in the same request share one fetch.
 *
 * A null session means the user is signed out. An undefined result means
 * the API could not verify the session, e.g. during a container restart.
 * Neither grants access, but only a signed-out user should be sent to login.
 */
export const getSession = cache(async (): Promise<SessionData | null | undefined> => {
  const MAX_RETRIES = 3;
  const RETRY_DELAY = 1000; // ms

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const data = await serverApi.get<SessionData | null>("auth/get-session", {
        cache: "no-store",
      });
      return data ?? null;
    } catch (err) {
      observeCaughtError(err, "dashboard/lib/server/session");
      // 401 = genuinely unauthenticated - no point retrying
      if (err instanceof ServerApiError && err.status === 401) {
        return null;
      }
      // Network / timeout error - API may be restarting, retry
      if (attempt < MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY));
        continue;
      }
      break;
    }
  }
  return undefined;
});

/* ------------------------------------------------------------------ */
/*  Deployment info (short-lived cache shared between requests)       */
/* ------------------------------------------------------------------ */

export type DeploymentInfo = {
  selfHosted: boolean;
  deployMode: string;
  /** True when OpenShip runs ON a server (self-hosted, non-desktop) — the host
   *  is itself a deployable target, auto-registered as an isLocal server. */
  isServerHost?: boolean;
  /** Whether the box is currently a deploy target for itself (host control on).
   *  Tracks the operator's runtime Settings toggle, so it can differ from
   *  isServerHost (which is fixed by DEPLOY_MODE). Optional: an older API omits
   *  it, and consumers treat a missing value as "unknown / fall back to server". */
  hostControlEnabled?: boolean;
  authMode: "cloud" | "local" | "none";
  /** Running server release. Optional because older APIs omit it. */
  version?: string;
  /**
   * Which product this instance presents itself as — "platform" (the full deploy
   * platform) or "mail" (Openship Mail). Resolved by the API's single
   * product-mode resolver, so it already accounts for CLOUD_MODE and the
   * operator's instance_settings toggle. Optional because an older API won't
   * send it; `resolveProductView` treats a missing value as "platform".
   */
  productMode?: "platform" | "mail";
  /**
   * Social-login providers the API actually has credentials for, advertised by
   * GET /health/env. The auth pages render exactly these (see
   * lib/auth-providers.ts) instead of assuming "cloud ⇒ github+google". Absent
   * on an older server — treat that as "none advertised", which reproduces the
   * old self-hosted behaviour.
   */
  authProviders?: AdvertisedAuthProvider[];
  cloudAuthUrl: string;
  cloudApiUrl: string;
  machineName?: string;
  hostDomain?: string;
  /**
   * Multi-user migration state. When non-default, the dashboard
   * should render a launcher screen pointing at migrationTargetUrl
   * instead of the normal UI — this instance no longer owns the
   * data and the operator should use the migrated URL.
   */
  teamMode?: "single_user" | "self_hosted_remote" | "cloud_hosted" | "tunneled";
  migrationTargetUrl?: string | null;
  /**
   * True while a migration is mid-flight. The dashboard must render
   * the in-progress launcher (not the normal UI, not the migrated
   * launcher) — the source DB is being cut over and any write would
   * 503. Flips back to false once the cutover finishes.
   */
  migrationInProgress?: boolean;
};

let _deploymentInfo: DeploymentInfo | null = null;
let _deploymentInfoFetchedAt = 0;

/**
 * Deployment info is mostly static, but during desktop onboarding
 * authMode can flip and during dev the API can restart with a
 * different cloud target. Short TTL in dev so a stale value never
 * latches for long; 30s in prod where the values truly are static.
 */
const DEPLOYMENT_INFO_TTL = process.env.NODE_ENV === "production" ? 30_000 : 2_000;

export interface GetDeploymentInfoOptions {
  /**
   * Bypass the module-level cache and re-fetch from the API. Required
   * for any caller that gates UI on `migrationInProgress` — the
   * migration lock can flip true→false (or false→true) faster than the
   * 30s TTL, and a stale cached value will route the operator to the
   * wrong screen during the cutover window. The login layout also needs
   * the current auth mode immediately after initial setup.
   */
  skipCache?: boolean;
}

/**
 * Fetch /health/env with one short retry on a transient (rate-limit /
 * overload) status. This is a bootstrap call the whole dashboard SSR depends
 * on, so a single blip must not cascade into a login 500. `/health/env` is
 * exempt from the API rate limiter, but the retry is cheap insurance against a
 * momentary 429/503 from any layer in front of it.
 */
async function fetchDeploymentInfoWithRetry(): Promise<DeploymentInfo> {
  try {
    return await serverApi.get<DeploymentInfo>("health/env");
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    if (status === 429 || status === 503) {
      await new Promise((r) => setTimeout(r, 250));
      return serverApi.get<DeploymentInfo>("health/env");
    }
    throw err;
  }
}

/**
 * Thrown when the API is unreachable and there's no cached deploy/auth mode.
 * Callers catch this (via getDeploymentInfoOrNull) to render an explicit
 * "API unavailable" screen instead of crashing SSR — see <ApiUnavailable />.
 */
export class ApiUnreachableError extends Error {
  override readonly name = "ApiUnreachableError";
}

export async function getDeploymentInfo(
  options: GetDeploymentInfoOptions = {},
): Promise<DeploymentInfo> {
  if (
    !options.skipCache &&
    _deploymentInfo &&
    Date.now() - _deploymentInfoFetchedAt < DEPLOYMENT_INFO_TTL
  ) {
    return _deploymentInfo;
  }

  try {
    _deploymentInfo = await fetchDeploymentInfoWithRetry();
    _deploymentInfoFetchedAt = Date.now();
  } catch (err) {
    observeCaughtError(err, "dashboard/lib/server/session");
    // Last-known-good beats a transient refetch failure.
    if (_deploymentInfo) {
      return _deploymentInfo;
    }

    // No cache + API unreachable. deployMode/authMode are REQUIRED and only the
    // API knows them — fabricating a value would render the wrong login flow.
    // Fail loud (same philosophy as runtime-config's invalid-target throw)
    // rather than guess; the orchestrator brings the API up before serving the
    // dashboard, so this only fires if the API is genuinely down.
    throw new ApiUnreachableError(
      "Cannot resolve deployment info: GET /health/env is unreachable and nothing is cached. " +
        "The dashboard refuses to render with a guessed deploy/auth mode — ensure the API is running.",
      { cause: err },
    );
  }
  return _deploymentInfo;
}

/**
 * Like {@link getDeploymentInfo}, but returns null when the API is unreachable
 * (and nothing is cached) instead of throwing — so a layout can render
 * <ApiUnavailable /> rather than crash into the error boundary. Any other error
 * (a real bug) still throws.
 */
export async function getDeploymentInfoOrNull(
  options: GetDeploymentInfoOptions = {},
): Promise<DeploymentInfo | null> {
  try {
    return await getDeploymentInfo(options);
  } catch (err) {
    if (err instanceof ApiUnreachableError) return null;
    throw err;
  }
}
