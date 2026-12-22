/**
 * Named rate-limit policies — the public surface of the rate-limit
 * module from a route's perspective.
 *
 * Add a route's rate-limit by name in `secureRouter`:
 *
 *   secureRouter.post("/auth/sign-in", { public: true, rateLimit: "auth-tight" }, ...)
 *   secureRouter.get("/projects",      { tag: "project:list", rateLimit: "read-authed" }, ...)
 *
 * Adding a policy:
 *   1. Add the entry below.
 *   2. Add the policy id to PolicyId.
 *   3. Document the use case in the description.
 *
 * Limits are deliberately conservative — easier to raise on operator
 * feedback than to retroactively tighten after an incident.
 */

import type { RateLimitPolicy } from "./types";

const MINUTE_MS = 60_000;

/** All policy ids — keep in sync with `POLICIES` below. */
export type PolicyId =
  | "actions-runtime"
  | "diagnostics"
  | "flood-ip"
  | "default-anon"
  | "default-authed"
  | "auth-tight"
  | "auth-loose"
  | "auth-otp-mail"
  | "transfer-chunk"
  | "mcp"
  | "read-authed"
  | "write-authed"
  | "webhook-ingress"
  | "webhook-flood"
  | "billing-portal"
  | "static-ticket"
  | "static-publish"
  | "mail-test-send"
  | "support-contact"
  | "support-reply"
  | "support-contact-ip";

export const POLICIES: Record<PolicyId, RateLimitPolicy> = {
  "support-contact-ip": {
    id: "support-contact-ip", limit: 20, windowMs: 15 * MINUTE_MS, subject: "ip",
    description: "Contact and support writes per trusted client IP, across accounts and API replicas.",
  },
  "actions-runtime": {
    id: "actions-runtime", limit: 1200, windowMs: MINUTE_MS, subject: "ip",
    description: "Capability-authenticated Actions artifact/cache metadata and bounded upload chunks, including runners behind a shared NAT.",
  },
  "diagnostics": {
    id: "diagnostics",
    limit: 20,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "Bounded browser error batches, including before sign-in; never an unmetered log ingestion endpoint.",
  },
  "support-reply": {
    id: "support-reply",
    limit: 30,
    windowMs: 15 * MINUTE_MS,
    subject: "user",
    description: "New replies to Cloud support tickets per authenticated customer, across API replicas.",
  },
  // Intake has no account requirement. The route checks this policy directly
  // using a hashed contact identity, alongside the ordinary per-IP limit.
  "support-contact": {
    id: "support-contact",
    limit: 5,
    windowMs: 15 * MINUTE_MS,
    subject: "user",
    description: "New Cloud support tickets per hashed contact address, across API replicas.",
  },
  /** Pre-auth flood ceiling on the whole `/api` tree (see middleware/
   *  rate-limiter.ts `floodGuard`). Its ONLY job is bounding abusive per-IP
   *  volume before authMiddleware runs its session DB lookup — a distinct
   *  bucket from the per-route policies, so it never double-charges them.
   *  Set well above the most generous per-user policy (`default-authed`, 3000)
   *  so a single legitimate authed client is always governed by its own
   *  per-route limit, never clipped by this guard. Coarse and generous on
   *  purpose; operators behind large shared NATs can raise it. */
  "flood-ip": {
    id: "flood-ip",
    limit: 6000,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "Pre-auth per-IP flood ceiling on /api — abuse bound, not shaping.",
  },

  /** Conservative default for unauthed routes. Per-IP. */
  "default-anon": {
    id: "default-anon",
    limit: 300,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "Default for public/unauthed routes (per-IP).",
  },

  /** Default for authed routes. Per-user — far more accurate than IP.
   *  ~50/s: a dashboard render fans out many concurrent reads (github/home,
   *  session, health/env, org lists) so the per-user ceiling is generous. */
  "default-authed": {
    id: "default-authed",
    limit: 3000,
    windowMs: MINUTE_MS,
    subject: "user",
    description: "Default for authed routes (per-user).",
  },

  /** Login / signup / password-reset. Tight per-IP gate against
   *  credential stuffing + brute-force. */
  "auth-tight": {
    id: "auth-tight",
    limit: 10,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "Login/signup/reset endpoints — per-IP, brute-force gate.",
  },

  "auth-otp-mail": {
    id: "auth-otp-mail",
    limit: 30,
    windowMs: 60 * MINUTE_MS,
    subject: "ip",
    description: "Cloud verification and password-reset email requests per trusted client IP.",
  },

  /** Authed auth operations (logout, switch org, session refresh).
   *  Looser than the login gate because session is already proven. */
  "auth-loose": {
    id: "auth-loose",
    limit: 60,
    windowMs: MINUTE_MS,
    subject: "user",
    description: "Authed session ops (logout, refresh) — per-user.",
  },

  /** Public direct-transfer chunks are cryptographically capability-gated but
   *  arrive in bursts. Bound abuse per IP without throttling a valid 500 MB move. */
  "transfer-chunk": {
    id: "transfer-chunk",
    limit: 240,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "Encrypted direct-transfer chunks — per-IP burst allowance.",
  },

  /** MCP JSON-RPC endpoint (/api/mcp). Per-IP because the endpoint
   *  authenticates the PAT/OAuth credential itself (an unauthed probe still
   *  does a DB lookup, so keep it bounded), but far higher than `auth-tight`:
   *  a single connected client fires many requests per session (initialize +
   *  tools/list + one per tools/call), which `auth-tight`'s 10/min throttled. */
  "mcp": {
    id: "mcp",
    limit: 300,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "MCP JSON-RPC endpoint — per-IP; generous for tool-call bursts.",
  },

  /** Read API — list, get, query. Per-user, generous. */
  "read-authed": {
    id: "read-authed",
    limit: 600,
    windowMs: MINUTE_MS,
    subject: "user",
    description: "Read API — per-user, generous.",
  },

  /** Write API — POST/PUT/PATCH/DELETE. Per-user, half of read. */
  "write-authed": {
    id: "write-authed",
    limit: 300,
    windowMs: MINUTE_MS,
    subject: "user",
    description: "Write API — per-user.",
  },

  /** Independent hook quotas preserve deliveries behind shared provider IPs. */
  "webhook-ingress": {
    id: "webhook-ingress",
    limit: 120,
    windowMs: MINUTE_MS,
    subject: "webhook",
    description: "Inbound webhook deliveries — per-endpoint and source IP.",
  },
  // Endpoint hints are untrusted before signature/token verification. Rotating
  // IDs must not provide an unlimited bypass of the ingress rate limit.
  "webhook-flood": {
    id: "webhook-flood",
    limit: 6000,
    windowMs: MINUTE_MS,
    subject: "ip",
    description: "Coarse inbound webhook ceiling per source IP, across endpoints.",
  },

  /** Billing portal — expensive Stripe round-trip. Per-org, tight. */
  "billing-portal": {
    id: "billing-portal",
    limit: 20,
    windowMs: MINUTE_MS,
    subject: "org",
    description: "Stripe portal / checkout creation — per-org.",
  },
  "static-ticket": {
    id: "static-ticket",
    limit: 15,
    windowMs: 60 * MINUTE_MS,
    subject: "org",
    description: "Bound pending Pages uploads independently of completed publications.",
  },
  "static-publish": {
    id: "static-publish",
    limit: 10,
    windowMs: 60 * MINUTE_MS,
    subject: "org",
    description: "Free static publications and replacements across all Cloud spaces in the account.",
  },
  "mail-test-send": {
    id: "mail-test-send",
    limit: 5,
    windowMs: MINUTE_MS,
    subject: "org",
    description: "Dashboard test emails per organization.",
  },
};

export function getPolicy(id: PolicyId): RateLimitPolicy {
  const p = POLICIES[id];
  if (!p) throw new Error(`rate-limit: unknown policy "${id}"`);
  return p;
}
