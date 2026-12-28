/**
 * Each subscribed workspace owns an immutable Oblien namespace. Existing dedicated
 * projects retain their organization namespace. All customer workspace
 * operations use short-lived namespace tokens, including operations on the SaaS.
 */
import { diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { createHash } from "node:crypto";
import { Oblien, OblienError, oblienApiBaseUrl } from "@repo/adapters";
import { OperationError } from "@repo/contracts";
import { AppError, safeErrorMessage } from "@repo/core";
import { repos } from "@repo/db";
import { env, runtimeTarget } from "../config/env";
import { cacheStore } from "./cache-store/index";
import { getOblienClient } from "./oblien-client";
import { issueWorkloadToken, workloadService } from "./oblien-workload";
import { createProvisionLock } from "./provision-lock";
import { initialCloudNamespacePolicy } from "./cloud-resource-limits";
import { assertNamespaceHasQuota } from "../modules/billing/billing-oblien-quota";
import { ensureCloudNamespace } from "./oblien-namespace";
import { OBLIEN_WEBHOOK_EVENTS, oblienWebhookUrl } from "./oblien-webhook-config";
import { cloudBillingOwner, ensureDefaultCloudWorkspace, type CloudWorkspaceScope } from "./cloud-workspace-scope";

export { getOblienClient } from "./oblien-client";

export { OBLIEN_WEBHOOK_EVENTS } from "./oblien-webhook-config";

export async function ensureOblienWebhook(): Promise<void> {
  if (!env.CLOUD_MODE) return;
  const secret = env.OBLIEN_WEBHOOK_SECRET;
  if (!secret) {
    throw new AppError("Cloud billing requires OBLIEN_WEBHOOK_SECRET", 503, "OBLIEN_WEBHOOK_NOT_CONFIGURED");
  }
  const url = oblienWebhookUrl(env.OBLIEN_WEBHOOK_URL, runtimeTarget.api);
  const client = getOblienClient();
  // SDK 2.3 includes billing lifecycle events, including cancellation/resume.
  const events = [...OBLIEN_WEBHOOK_EVENTS];
  const { webhooks } = await client.webhooks.list();
  const existing = webhooks.find((webhook) => webhook.url === url);
  if (existing) {
    await client.webhooks.update(existing.id, { events, secret, active: true, namespace: null });
  } else {
    await client.webhooks.create({ url, events, secret, description: "Openship cloud billing and entitlements" });
  }
}

/** Every subscribed server owns one immutable provider namespace. */
export async function ensureNamespace(organizationId: string, workspaceId?: CloudWorkspaceScope): Promise<string> {
  let owner = await cloudBillingOwner(organizationId, workspaceId);
  if (!owner.workspace) {
    const initial = await ensureDefaultCloudWorkspace(organizationId);
    owner = await cloudBillingOwner(organizationId, initial.id);
  }
  const selected = owner.workspace!.id;
  return createProvisionLock(`cloud:namespace:workspace:${selected}`).run(async () => {
    const existing = await cloudBillingOwner(organizationId, selected);
    if (!existing.workspace || existing.workspace.deletionInProgress)
      throw new AppError("Managed server is unavailable", 409, "CLOUD_WORKSPACE_DELETING");
    if (existing.namespace) return existing.namespace;
    const slug = `os-w-${createHash("sha256").update(selected).digest("hex").slice(0, 40)}`;
    await ensureCloudNamespace({
      name: `Openship ${existing.workspace.name}`, slug,
      ...initialCloudNamespacePolicy(),
    });
    await repos.cloudWorkspace.setNamespace(selected, organizationId, slug);
    return slug;
  });
}

// This memo contains a successful READ, never a quota grant. Spend operations
// also check fresh entitlement and balance immediately before provisioning.
async function quotaAssertedStore() {
  return cacheStore<number>("oblien-policy-verified", { maxSize: 10_000 });
}

export async function ensureNamespaceWithQuota(organizationId: string, workspaceId?: CloudWorkspaceScope): Promise<string> {
  const namespace = await ensureNamespace(organizationId, workspaceId);
  const owner = await cloudBillingOwner(organizationId, workspaceId);
  const store = await quotaAssertedStore();
  if (!await store.get(namespace)) {
    await assertNamespaceHasQuota(organizationId, owner.workspaceId);
    await store.set(namespace, Date.now(), 60);
  }
  return namespace;
}

export async function __resetQuotaAssertedForTests(): Promise<void> {
  await (await quotaAssertedStore()).invalidateByPrefix("");
}

export interface NamespaceTokenResult {
  token: string;
  namespace: string;
  expiresAt: string;
  providerApiUrl: string;
}

export interface NamespaceClientResult {
  client: Oblien;
  namespace: string;
}

export async function issueNamespaceToken(organizationId: string, workspaceId?: CloudWorkspaceScope): Promise<NamespaceTokenResult> {
  if (!env.CLOUD_MODE) {
    if (!workspaceId) throw new AppError("Choose a managed server before requesting execution access", 409, "DEPLOYMENT_SERVER_REQUIRED");
    const { remoteServerConnection } = await import("./cloud/server-connection");
    const connection = await remoteServerConnection(organizationId, workspaceId);
    return { token: connection.token, namespace: connection.namespace, expiresAt: connection.expiresAt, providerApiUrl: connection.providerApiUrl };
  }
  const namespace = await ensureNamespaceWithQuota(organizationId, workspaceId);
  try {
    const result = await issueWorkloadToken(namespace, 1800);
    return { token: result.token, namespace, expiresAt: result.expiresAt, providerApiUrl: oblienApiBaseUrl(env.OBLIEN_API_URL).toString() };
  } catch (error) {
    errorDiagnostics.warn("platform/engine/lib/openship-cloud", `[oblien] token issuance failed for org ${organizationId}: ${safeErrorMessage(error)}`, error);
    if (error instanceof OblienError && typeof error.status === "number" && [429, 502, 503, 504].includes(error.status)) {
      const retry = (error.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
      throw new OperationError(error.message, error.status, error.code,
        typeof retry === "number" && Number.isInteger(retry) && retry >= 0 && retry <= 86400 ? { retryAfterSeconds: retry } : undefined);
    }
    throw new AppError("Cloud access is temporarily unavailable. Please retry.", 503, "CLOUD_TOKEN_UNAVAILABLE");
  }
}

function namespaceTokenKey(organizationId: string, namespace: string, providerApiUrl: string) {
  return createHash("sha256").update(JSON.stringify([
    organizationId, namespace, providerApiUrl, workloadService(namespace) ?? env.OBLIEN_TOKEN,
  ])).digest("hex");
}

async function internalNamespaceToken(organizationId: string, workspaceId?: CloudWorkspaceScope) {
  // Authorization is always read before cache lookup. A token cache must never
  // turn a deleted/moved workspace into access granted by an earlier request.
  const namespace = await ensureNamespaceWithQuota(organizationId, workspaceId);
  const key = namespaceTokenKey(organizationId, namespace, oblienApiBaseUrl(env.OBLIEN_API_URL).toString());
  const store = await cacheStore<NamespaceTokenResult>("oblien-internal-tokens", { maxSize: 10_000 });
  const readFresh = async () => {
    const cached = await store.get(key);
    return cached && Date.parse(cached.expiresAt) - Date.now() > 60_000 ? cached : undefined;
  };
  const cached = await readFresh();
  if (cached) return cached;
  return createProvisionLock(`cloud:namespace-token:${key}`).run(async () => {
    const renewed = await readFresh();
    if (renewed) return renewed;
    const credentials = await issueNamespaceToken(organizationId, workspaceId);
    if (credentials.namespace !== namespace || credentials.providerApiUrl !== oblienApiBaseUrl(env.OBLIEN_API_URL).toString())
      throw new AppError("Cloud execution ownership changed", 409, "CLOUD_NAMESPACE_MISMATCH");
    const ttl = Math.floor((Date.parse(credentials.expiresAt) - Date.now() - 60_000) / 1000);
    if (!credentials.token || !Number.isFinite(ttl) || ttl <= 0)
      throw new AppError("Cloud returned invalid execution credentials", 502, "CLOUD_TOKEN_INVALID");
    await store.set(key, credentials, Math.min(ttl, 1740));
    return credentials;
  });
}

async function invalidateInternalToken(organizationId: string, credentials: NamespaceTokenResult) {
  const key = namespaceTokenKey(organizationId, credentials.namespace, credentials.providerApiUrl);
  const store = await cacheStore<NamespaceTokenResult>("oblien-internal-tokens", { maxSize: 10_000 });
  await createProvisionLock(`cloud:namespace-token:${key}`).run(async () => {
    // A late rejection of the old token must not evict a newer renewal.
    if ((await store.get(key))?.token === credentials.token) await store.delete(key);
  });
}

export async function getNamespaceClient(
  organizationId: string,
  workspaceId?: CloudWorkspaceScope,
  initialCredentials?: NamespaceTokenResult,
): Promise<NamespaceClientResult> {
  // Public token issuance stays independent: revoking a desktop's token cannot
  // revoke the SaaS's shared execution credentials. Linked instances continue
  // to obtain their authority from their remote connection on each lookup.
  const reuse = env.CLOUD_MODE && !initialCredentials;
  const obtain = () => reuse
    ? internalNamespaceToken(organizationId, workspaceId)
    : issueNamespaceToken(organizationId, workspaceId);
  let credentials = initialCredentials ?? await obtain();
  const { namespace, providerApiUrl } = credentials;
  return {
    client: new Oblien({
      token: credentials.token,
      baseUrl: credentials.providerApiUrl,
      tokenRefresh: {
        expiresAt: credentials.expiresAt,
        refresh: async () => {
          const next = await obtain();
          if (next.namespace !== namespace || next.providerApiUrl !== providerApiUrl)
            throw new AppError(
              "Cloud execution ownership changed",
              409,
              "CLOUD_NAMESPACE_MISMATCH",
            );
          credentials = next;
          return next;
        },
        invalidate: reuse ? (rejectedToken) => invalidateInternalToken(organizationId, { ...credentials, token: rejectedToken }) : undefined,
      },
    }),
    namespace,
  };
}
