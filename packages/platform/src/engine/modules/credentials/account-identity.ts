import { z } from "zod";
import { cloudflareFetch, cloudflareTokenOwner } from "../../lib/cloudflare-api";

/** Only the address is public. Never copy a profile, token response or key to the connection. */
export function accountEmail(value: unknown, ...tokens: (string | undefined)[]) {
  if (typeof value !== "string" || value.length > 254 || tokens.some(token => token && value.includes(token)))
    return;
  return z.email().safeParse(value.trim()).data;
}

export async function cloudflareUserEmail(token: string) {
  if (cloudflareTokenOwner(token) !== "user") return;
  try {
    const profile = await cloudflareFetch<{ email?: unknown }>(token, "/user", { timeoutMs: 2000 });
    return accountEmail(profile?.email, token);
  } catch {
    // diagnostics-ignore: reading the user profile is optional and must never invalidate DNS or Workers.
    return;
  }
}
