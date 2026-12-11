/**
 * Reads a user's current groups from Authentik's directory API.
 *
 * Openship keeps the Authentik link as account (providerId "oidc",
 * accountId JSON [issuer, sub]). With the provider's hashed_user_id subject
 * mode, `sub` equals the directory user's `uid`. The directory is searched by
 * email and the result must match that exact uid, so a changed or reused
 * email address never selects a different person.
 *
 * Results are cached briefly per subject: removing someone from a group or
 * deactivating them takes effect within CACHE_TTL_MS.
 */
import { AppError } from "@repo/core";

const CACHE_TTL_MS = 15_000;
const CACHE_MAX = 500;
const REQUEST_TIMEOUT_MS = 10_000;

export interface ShipDirectoryUser {
  active: boolean;
  groups: string[];
}

export interface ShipDirectory {
  /** null: no directory user has this subject (deleted, or email changed in Authentik). */
  lookup(email: string, subject: string): Promise<ShipDirectoryUser | null>;
}

export class ShipUpstreamError extends AppError {
  constructor(message: string) {
    super(message, 502, "SHIP_UPSTREAM_UNAVAILABLE");
    this.name = "ShipUpstreamError";
  }
}

interface AuthentikUser {
  uid?: unknown;
  is_active?: unknown;
  groups_obj?: unknown;
}

export function createAuthentikDirectory(options: {
  baseUrl: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}): ShipDirectory {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; user: ShipDirectoryUser | null }>();

  async function fetchUser(email: string, subject: string): Promise<ShipDirectoryUser | null> {
    const url = new URL(`${base}/api/v3/core/users/`);
    url.searchParams.set("email", email);
    url.searchParams.set("include_groups", "true");
    url.searchParams.set("include_roles", "false");
    url.searchParams.set("page_size", "20");
    let response: Response;
    try {
      response = await doFetch(url.href, {
        headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new ShipUpstreamError("Authentik is unreachable; cannot verify Ship access");
    }
    if (!response.ok)
      throw new ShipUpstreamError(`Authentik directory lookup failed (HTTP ${response.status}); cannot verify Ship access`);
    const body = (await response.json().catch(() => null)) as { results?: unknown } | null;
    if (!body || !Array.isArray(body.results))
      throw new ShipUpstreamError("Authentik returned an unexpected directory response");
    const match = (body.results as AuthentikUser[]).find((user) => user.uid === subject);
    if (!match) return null;
    const groups = Array.isArray(match.groups_obj)
      ? match.groups_obj
          .map((group) => (group && typeof group === "object" ? (group as { name?: unknown }).name : undefined))
          .filter((name): name is string => typeof name === "string")
      : [];
    return { active: match.is_active === true, groups };
  }

  return {
    async lookup(email, subject) {
      const hit = cache.get(subject);
      if (hit && hit.expires > now()) return hit.user;
      const user = await fetchUser(email, subject);
      if (cache.size >= CACHE_MAX) cache.clear();
      cache.set(subject, { expires: now() + CACHE_TTL_MS, user });
      return user;
    },
  };
}
