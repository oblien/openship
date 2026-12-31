import { Oblien } from "@repo/adapters";
import { env } from "../config/env";
import { getOblienClient } from "./oblien-client";

/** Only server-resolved namespace slugs select an issuer. Operators delegate
 * existing namespaces explicitly, independently of billing and provisioning. */
export function workloadService(namespace: string) {
  const selected = env.OBLIEN_SERVICE_NAMESPACES;
  if (!selected) return;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(namespace)) throw new Error("Invalid Cloud namespace");
  if (!selected.has(namespace)) return;
  const { OBLIEN_SERVICE_ID: id, OBLIEN_SERVICE_TOKEN: token } = env;
  if (!env.CLOUD_MODE || !id || !token || token === env.OBLIEN_TOKEN)
    throw new Error("Cloud workload service is unavailable");
  return { id, token };
}

type ClientFactory = (options: ConstructorParameters<typeof Oblien>[0]) => Oblien;

export async function issueWorkloadToken(
  namespace: string,
  ttl: number,
  createClient?: ClientFactory,
) {
  const service = workloadService(namespace);
  if (!service) {
    const owner = getOblienClient(); // Preserve the Cloud-only guard for timed reads too.
    const client = createClient
      ? createClient({ token: env.OBLIEN_TOKEN!, baseUrl: env.OBLIEN_API_URL })
      : owner;
    return client.tokens.create({ scope: "namespace", namespace, ttl });
  }

  // Never retry with the owner on denial, expiry, revocation or transport error.
  const options = { token: service.token, baseUrl: env.OBLIEN_API_URL };
  const client = createClient ? createClient(options) : new Oblien(options);
  const grant = await client.serviceAccounts.issueToken(service.id, { namespace, ttl });
  const remaining = Date.parse(grant.expiresAt) - Date.now();
  if (
    grant.success !== true ||
    grant.scope !== "namespace" ||
    typeof grant.token !== "string" ||
    !grant.token.trim() ||
    grant.token === service.token ||
    grant.token === env.OBLIEN_TOKEN ||
    ("namespace" in grant && grant.namespace !== namespace) ||
    !Number.isInteger(grant.ttl) ||
    grant.ttl < 1 ||
    grant.ttl > ttl ||
    !(remaining > 0) ||
    remaining > (grant.ttl + 60) * 1000
  )
    throw new Error("Invalid Cloud workload credentials");
  return grant;
}
