import { createHmac } from "node:crypto";
import { env } from "../config/env";

/**
 * Deterministic verification token for a hostname.
 * HMAC-SHA256(hostname, secret) → hex prefix. Same input always produces the
 * same output so preview records, stored tokens, and the verify check match —
 * regardless of which path created the domain row (custom-domain connect OR a
 * custom public endpoint via syncProjectPublicRoutes).
 * Scoped proofs include the organization so a published value from
 * a previous tenant cannot verify the same hostname in another organization.
 *
 * Lives here (not in domain.service) so `project-route-store` can set the same
 * token on custom endpoint rows without importing the domain service (cycle).
 */
export function generateToken(hostname: string, organizationId?: string): string {
  const host = hostname.toLowerCase();
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(organizationId ? JSON.stringify(["domain-ownership", organizationId, host]) : host)
    .digest("hex")
    .slice(0, 16);
}
