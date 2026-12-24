/**
 * X (Twitter) notification channel — provider helpers.
 *
 * OpenShip is an OAuth 2.0 client of X (Authorization Code + PKCE). The
 * operator registers one X app and sets X_CLIENT_ID (+ X_CLIENT_SECRET for a
 * confidential "Web App" client); each user then connects their own X account
 * to a channel. Tokens live encrypted in that channel's config, so no extra
 * table is needed:
 *
 *   pending  { pendingAuth: { stateHash, verifier (encrypted), expiresAt } }
 *   live     { accessToken, refreshToken (encrypted), expiresAt, accountId, username }
 *
 * Access tokens last ~2h; `offline.access` grants a refresh token that X
 * rotates on every use, so refreshes must be serialized (see the X worker).
 *
 * Posts are PUBLIC. The post text is deliberately smaller than other channels:
 * headline, short message and project/service/URL only — never error text,
 * log excerpts, commit SHAs or resource ids.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createProvisionLock } from "./provision-lock";
import { env } from "@repo/platform/engine/config/env";
import { resolveApiPublicUrl } from "@repo/platform/engine/lib/public-url";
import { safeFetch, type SafeFetchResponse } from "@repo/platform/engine/lib/safe-fetch";

export const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
export const X_ME_URL = "https://api.x.com/2/users/me";
export const X_POST_URL = "https://api.x.com/2/tweets";
export const X_SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access"];
/** How long a started "Connect X" round trip stays valid. */
export const X_AUTH_TTL_MS = 10 * 60_000;
/** Refresh this long before the access token actually expires. */
export const X_REFRESH_SKEW_MS = 60_000;
export const X_POST_LIMIT = 280;

export interface XPendingAuth {
  stateHash: string;
  verifier: string;
  expiresAt: string;
}

export interface XChannelConfig {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  accountId?: string;
  username?: string;
  pendingAuth?: XPendingAuth;
}

export interface XTokens {
  accessToken: string;
  refreshToken?: string;
  expiresInSeconds: number;
}

/** A failed X API call. `status` is the HTTP status; `permanent` means a retry cannot help. */
export class XProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly permanent = false,
  ) {
    super(message);
  }
}

// Authorization and refresh both mutate the same rotating grant.
export const xChannelLock = (id: string) => createProvisionLock(`notification-x:${id}`);

export function xOAuthConfigured(): boolean {
  return !!env.X_CLIENT_ID?.trim();
}

/** The callback registered in the X developer portal. */
export function xRedirectUri(): string {
  return `${resolveApiPublicUrl()}/api/notifications/x/callback`;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * Start a PKCE round trip for one channel. The state carries the channel id
 * so the callback can locate the owner's channel. Persist only the hash.
 */
export function createXAuthorization(channelId: string) {
  const state = `${channelId}.${randomBytes(32).toString("base64url")}`;
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(X_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", env.X_CLIENT_ID!.trim());
  url.searchParams.set("redirect_uri", xRedirectUri());
  url.searchParams.set("scope", X_SCOPES.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return {
    authorizeUrl: url.toString(),
    stateHash: hash(state),
    verifier,
    expiresAt: new Date(Date.now() + X_AUTH_TTL_MS).toISOString(),
  };
}

/** Channel id half of a state value, or null when malformed. */
export function channelIdFromXState(state: string): string | null {
  // Match the generated channel ID and 32-byte base64url nonce before acquiring a lock.
  return /^([A-Za-z0-9_-]{1,128})\.[A-Za-z0-9_-]{43}$/.exec(state)?.[1] ?? null;
}

export function xStateMatches(state: string, pending: XPendingAuth | undefined): boolean {
  if (!pending?.stateHash || !pending.expiresAt) return false;
  if (!(Date.parse(pending.expiresAt) > Date.now())) return false;
  const a = Buffer.from(hash(state), "hex");
  const b = Buffer.from(pending.stateHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function xResponseJson(res: SafeFetchResponse): Promise<Record<string, unknown>> {
  // A JSON parser's error can quote the grant. Never propagate the raw response.
  try {
    const value = await res.json();
    if (value && typeof value === "object") return value as Record<string, unknown>;
  } catch {
    throw new XProviderError("X returned invalid JSON", res.status);
  }
  throw new XProviderError("X returned an invalid response", res.status);
}

async function tokenRequest(params: Record<string, string>): Promise<XTokens> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const clientId = env.X_CLIENT_ID?.trim();
  if (!clientId) throw new XProviderError("X is not configured on this OpenShip instance", undefined, true);
  const secret = env.X_CLIENT_SECRET?.trim();
  const body = new URLSearchParams({ ...params, client_id: clientId });
  // Confidential clients authenticate with HTTP Basic; public clients send client_id only.
  if (secret) headers.Authorization = `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;
  const res = await safeFetch(X_TOKEN_URL, { method: "POST", headers, body: body.toString(), timeoutMs: 10_000 });
  if (!res.ok) {
    // 400/401 from the token endpoint means the grant is dead (revoked, reused,
    // expired) — reconnecting is the only fix.
    const permanent = res.status === 400 || res.status === 401;
    throw new XProviderError(
      permanent ? "X authorization expired or was revoked. Reconnect the X account" : "X token request failed",
      res.status,
      permanent,
    );
  }
  const data = await xResponseJson(res);
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new XProviderError("X returned no access token", res.status);
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : undefined,
    expiresInSeconds: typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 7200,
  };
}

export function exchangeXCode(code: string, verifier: string): Promise<XTokens> {
  return tokenRequest({
    grant_type: "authorization_code",
    code,
    redirect_uri: xRedirectUri(),
    code_verifier: verifier,
  });
}

export function refreshXTokens(refreshToken: string): Promise<XTokens> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
}

/** The connected account, shown on the channel so users know who posts. */
export async function fetchXAccount(accessToken: string): Promise<{ id: string; username: string }> {
  const res = await safeFetch(X_ME_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
    timeoutMs: 10_000,
  });
  if (!res.ok) throw new XProviderError("The X account could not be read", res.status);
  const body = await xResponseJson(res);
  const account = body.data as { id?: unknown; username?: unknown } | undefined;
  const id = account?.id, username = account?.username;
  if (typeof id !== "string" || typeof username !== "string") {
    throw new XProviderError("X returned an unexpected account response", res.status);
  }
  return { id, username };
}

/** Post one text update. Maps the common X failures to actionable messages. */
export async function postToX(accessToken: string, text: string): Promise<void> {
  const res = await safeFetch(X_POST_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    timeoutMs: 10_000,
  });
  if (res.ok) return;
  if (res.status === 401) {
    throw new XProviderError("X rejected the access token. Reconnect the X account", 401, true);
  }
  if (res.status === 403 && /duplicate/i.test(await res.text())) {
    // X refuses an identical post from the same account; retrying the same text cannot succeed.
    throw new XProviderError("X rejected a duplicate post", 403, true);
  }
  if (res.status === 403) {
    throw new XProviderError("X refused the post. Check the app's write permission and the account's status", 403, true);
  }
  if (res.status === 429) throw new XProviderError("X rate limit reached", 429);
  throw new XProviderError("X delivery failed", res.status);
}

/* ─── Post text ─────────────────────────────────────────────────────────── */

const URL_PATTERN = /https?:\/\/[^\s]+/g;
/** X wraps every link in t.co, so each URL costs this much regardless of length. */
const X_URL_WEIGHT = 23;

/** Code point weight under X's counting rules (twitter-text v3): Latin-ish ranges count 1, the rest 2. */
function charWeight(cp: number): number {
  return (cp <= 0x10ff) || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037)
    ? 1
    : 2;
}

function plainWeight(text: string): number {
  let n = 0;
  for (const ch of text) n += charWeight(ch.codePointAt(0)!);
  return n;
}

/** Weighted length as X counts it, URLs included. */
export function xWeightedLength(text: string): number {
  let total = 0, last = 0;
  for (const m of text.matchAll(URL_PATTERN)) {
    total += plainWeight(text.slice(last, m.index)) + X_URL_WEIGHT;
    last = m.index! + m[0].length;
  }
  return total + plainWeight(text.slice(last));
}

/** "…" (U+2026) sits outside X's single-weight ranges, so it costs 2. */
const ELLIPSIS_WEIGHT = charWeight(0x2026);

/** Clamp plain text to `max` weighted characters, ending in an ellipsis when cut. */
function clampWeighted(text: string, max: number): string {
  if (plainWeight(text) <= max) return text;
  let out = "", n = 0;
  for (const ch of text) {
    const w = charWeight(ch.codePointAt(0)!);
    if (n + w > max - ELLIPSIS_WEIGHT) break;
    out += ch;
    n += w;
  }
  return `${out.trimEnd()}…`;
}

export interface XPostInput {
  title: string;
  message?: string;
  project?: string;
  service?: string;
  url?: string;
}

/**
 * Build the post. The URL is kept whole (a cut link is useless) and the
 * headline wins over the message when space runs out.
 */
export function buildXPostText(input: XPostInput): string {
  const context = [input.project, input.service].filter(Boolean).join(" / ");
  const url = input.url && /^https?:\/\/\S+$/.test(input.url) ? input.url : undefined;
  const reserved = url ? X_URL_WEIGHT + 1 : 0; // newline before the link
  const budget = X_POST_LIMIT - reserved;

  const head = clampWeighted(input.title.trim(), budget);
  let text = head;
  const extras = [context, input.message?.trim()].filter((s): s is string => !!s);
  for (const extra of extras) {
    const remaining = budget - plainWeight(text) - 1;
    const cleaned = extra.replace(URL_PATTERN, "").trim();
    if (remaining < 8) break;
    if (cleaned) text += `\n${clampWeighted(cleaned, remaining)}`;
  }
  return url ? `${text}\n${url}` : text;
}
