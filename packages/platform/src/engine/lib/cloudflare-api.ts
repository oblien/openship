import { CloudflareApiError, cloudflareFetch } from "@repo/adapters/cloudflare-api";

export {
  CloudflareApiError,
  cloudflareFetch,
  cloudflareList,
  cloudflareRequest,
  type CloudflareEnvelope,
} from "@repo/adapters/cloudflare-api";

/** Older tokens have no reliable owner signal. Never infer it from a zone owner. */
export function cloudflareTokenOwner(token: string) {
  if (token.startsWith("cfut_")) return "user";
  if (token.startsWith("cfat_")) return "account";
}

/** Read the resource needed for domain discovery. Both user and account tokens can do this. */
export async function checkCloudflareZoneAccess(token: string) {
  const zones = await cloudflareFetch<unknown>(token, "/zones?status=active&per_page=1");
  if (!Array.isArray(zones))
    throw new CloudflareApiError(502, "Cloudflare returned an invalid zone list.");
}
