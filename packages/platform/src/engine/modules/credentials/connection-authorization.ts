import { createHash, randomBytes } from "node:crypto";
import { AppError, ConflictError, DESKTOP_CONNECTION_STATE_PREFIX, connectionAuthorizationLifetime, NotFoundError, type ConnectionOAuthProvider } from "@repo/core";
import { repos } from "@repo/db";
import { env } from "../../config/env";
import type { ConnectionAuthorizationInput, CompleteConnectionAuthorizationInput } from "@repo/contracts";
import type { ExecutionContext } from "../../../context";
import { cacheStore } from "../../lib/cache-store";
import { encrypt, decrypt } from "../../lib/encryption";
import { createProvisionLock } from "../../lib/provision-lock";
import { resolveDashboardPublicUrl } from "../../lib/public-url";
import {
  readCredentialSecrets,
  writeCredentialSecrets,
  sanitizeCredential,
} from "./credential.service";
import {
  providerJson,
  verifyProviderAccess,
  type MigrationProvider,
  type ProviderAccess,
} from "./provider-api";

import { checkCloudflareZoneAccess } from "../../lib/cloudflare-api";
import { accountEmail } from "./account-identity";
import { bindWorkerAccount, workerAccessGranted, workerScopes } from "./cloudflare/oauth";
import publicCloudflareClient from "./cloudflare-public-client.json";

const CALLBACK = "/connections/callback";
const tokenEndpoints: Record<ConnectionOAuthProvider, string> = {
  digitalocean: "https://cloud.digitalocean.com/v1/oauth/token",
  cloudflare: "https://dash.cloudflare.com/oauth2/token",
  oblien: "https://api.oblien.com/v2/oauth/token",
  gitlab: "https://gitlab.com/oauth/token",
  railway: "https://backboard.railway.com/oauth/token",
  vercel: "https://api.vercel.com/v2/oauth/access_token",
};
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const digitalOceanDnsScopes = ["domain:read", "domain:create", "domain:update", "domain:delete"];
interface AuthorizationState {
  dnsAccess?: "manage";
  workerAccess?: ConnectionAuthorizationInput["workerAccess"];
  organizationId: string;
  userId: string;
  session: string;
  provider: ConnectionOAuthProvider;
  name: string;
  verifier: string;
  publicClientId?: string;
  redirectUri: string;
}
interface TokenResponse {
  info?: { email?: unknown };
  vm_id?: string;
  scope?: string;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  team_id?: string | null;
  installation_id?: string;
  configuration_id?: string;
}

function nativeOblien(provider: ConnectionOAuthProvider) {
  return provider === "oblien" && env.DEPLOY_MODE === "desktop" && !env.CLOUD_MODE;
}

const oblienScopes = () => [
  "vm.read", "vm.runtime",
  ...(process.env.OPENSHIP_CONNECTION_OBLIEN_FIREWALL_READ === "true" ? ["vm.firewall.read"] : []),
  ...(process.env.OPENSHIP_CONNECTION_OBLIEN_POWER === "true" ? ["vm.power"] : []),
].join(" ");

async function nativeClientId(redirectUri: string) {
  const callback = new URL(redirectUri);
  if (callback.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(callback.hostname))
    throw new AppError("The native OAuth client requires a local callback.", 400, "CONNECTION_CALLBACK_INVALID");
  const key = callback.origin + ":" + oblienScopes();
  return createProvisionLock(`connection:public-registration:${digest(key)}`).run(async () => {
    const store = await cacheStore<string>("oblien-public-client", { maxSize: 5 });
    const cached = await store.get(key);
    if (cached) return cached;
    const registered = await providerJson<{ client_id?: string }>(new URL("https://api.oblien.com/v2/oauth/register"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "OpenShip Desktop", redirect_uris: [redirectUri],
        response_types: ["code"], grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none", scope: oblienScopes() }),
    });
    if (!registered.client_id || registered.client_id.length > 512)
      throw new AppError("Oblien could not register this Desktop installation.", 502, "CONNECTION_REGISTRATION_FAILED");
    await store.set(key, registered.client_id, 24 * 60 * 60_000);
    return registered.client_id;
  });
}

function application(provider: ConnectionOAuthProvider) {
  const prefix = `OPENSHIP_CONNECTION_${provider.toUpperCase()}`;
  const nativeClient = nativeOblien(provider);
  const publicId = nativeClient && process.env.OPENSHIP_DESKTOP_OBLIEN_CLIENT_ID?.trim();
  const clientId = publicId || process.env[`${prefix}_CLIENT_ID`]?.trim();
  const clientSecret = publicId ? undefined : process.env[`${prefix}_CLIENT_SECRET`]?.trim();
  const slug = process.env[`${prefix}_INTEGRATION_SLUG`]?.trim();
  if (
    !clientId ||
    (!clientSecret && !nativeClient) ||
    (provider === "vercel" && (!slug || !/^[a-z0-9-]+$/.test(slug)))
  )
    return null;
  return { clientId, clientSecret, slug };
}

/** A local browser must receive the callback on its own origin. Desktop can
 * return from the registered HTTPS callback through its existing OS deep link,
 * even when its embedded dashboard is listening on a dynamic loopback port. */
function localCloudflareApplication(desktop: boolean) {
  if (env.CLOUD_MODE) return null;
  const dashboard = new URL(resolveDashboardPublicUrl());
  if (!["localhost", "127.0.0.1", "[::1]"].includes(dashboard.hostname)) return null;
  const useDesktopBridge = desktop && env.DEPLOY_MODE === "desktop";
  const clientId =
    (!useDesktopBridge && process.env.OPENSHIP_LOCAL_CLOUDFLARE_PUBLIC_CLIENT_ID?.trim()) ||
    publicCloudflareClient.clientId.trim();
  if (!clientId) return null;
  const redirectUri = useDesktopBridge
    ? publicCloudflareClient.desktopRedirectUri
    : publicCloudflareClient.browserRedirectUri;
  if (!useDesktopBridge && new URL(CALLBACK, dashboard).href !== redirectUri) return null;
  return { clientId, clientSecret: undefined, slug: undefined, redirectUri };
}

export function connectionAuthorizationAvailable(
  provider: ConnectionOAuthProvider,
  desktop = false,
): boolean {
  if (application(provider) || nativeOblien(provider)) return true;
  return provider === "cloudflare" && !!localCloudflareApplication(desktop);
}

export function cloudflareOAuthMode() {
  const mode = process.env.OPENSHIP_CLOUDFLARE_WORKER_OAUTH;
  return !mode || mode === "deploy" ? "deploy" : mode === "read" ? "read" : "off";
}

/** Organization connection grants are separate from Better Auth sign-in accounts.
 * The authenticated completion binds state to the initiating user AND session.
 * Redis in Cloud and the shared DB lock make consumption single-use across replicas. */
export async function beginConnectionAuthorization(
  ctx: ExecutionContext,
  input: ConnectionAuthorizationInput,
) {
  if (input.workerAccess !== undefined) {
    if (
      input.provider !== "cloudflare" ||
      input.dnsAccess ||
      !["read", "deploy"].includes(input.workerAccess)
    )
      throw new AppError("Choose one Cloudflare authorization type.", 400);
    const mode = cloudflareOAuthMode();
    if (mode === "off" || (mode === "read" && input.workerAccess !== "read"))
      throw new AppError("This Cloudflare permission is not configured. Use an API token.", 409);
  }
  const configured = application(input.provider);
  const local =
    !configured && input.provider === "cloudflare"
      ? localCloudflareApplication(!!input.desktop)
      : null;
  const redirectUri = local?.redirectUri ?? new URL(CALLBACK, resolveDashboardPublicUrl()).href;
  const app =
    configured ??
    local ??
    (nativeOblien(input.provider)
      ? { clientId: await nativeClientId(redirectUri), clientSecret: undefined, slug: undefined }
      : null);
  if (!app)
    throw new AppError(
      "This connection's OAuth application is not configured. Use an API token.",
      503,
      "CONNECTION_OAUTH_UNAVAILABLE",
    );
  if (!input.name.trim())
    throw new AppError("A connection name is required", 400, "CONNECTION_NAME_REQUIRED");
  if (await repos.credential.nameTaken(ctx.organizationId, input.provider, null, input.name.trim()))
    throw new ConflictError("A connection with this name already exists");
  const state = (input.desktop ? DESKTOP_CONNECTION_STATE_PREFIX : "") + randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const binding: AuthorizationState = {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    session: digest(ctx.sessionId),
    provider: input.provider,
    name: input.name.trim(),
    verifier,
    ...(input.workerAccess && { workerAccess: input.workerAccess }),
    ...(input.provider === "cloudflare" && input.dnsAccess && { dnsAccess: input.dnsAccess }),
    ...(!app.clientSecret && { publicClientId: app.clientId }),
    redirectUri,
  };
  const store = await cacheStore<string>("connection-authorization", { maxSize: 1000 });
  await store.set(digest(state), encrypt(JSON.stringify(binding)), connectionAuthorizationLifetime(input.provider));
  const url =
    input.provider === "cloudflare"
      ? new URL("https://dash.cloudflare.com/oauth2/auth")
      : input.provider === "digitalocean"
        ? new URL("https://cloud.digitalocean.com/v1/oauth/authorize")
      : input.provider === "oblien"
        ? new URL("https://api.oblien.com/v2/oauth/authorize")
        : input.provider === "railway"
          ? new URL("https://backboard.railway.com/oauth/auth")
          : input.provider === "gitlab"
            ? new URL("https://gitlab.com/oauth/authorize")
            : new URL(`https://vercel.com/integrations/${app.slug}/new`);
  url.searchParams.set("state", state);
  if (input.provider !== "vercel") {
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: app.clientId,
      redirect_uri: redirectUri,
      ...(input.provider === "cloudflare"
        ? {
            scope: binding.workerAccess
              ? workerScopes(binding.workerAccess).join(" ")
              : binding.dnsAccess === "manage"
                ? "zone.read dns.write offline_access"
                : "zone.read offline_access",
          }
        : input.provider === "digitalocean" ? { scope: digitalOceanDnsScopes.join(" ") }
        : input.provider === "oblien"
          ? {
              resource: "https://api.oblien.com/v2",
              scope: oblienScopes(),
              ...(input.setup === "new" && { setup: "new" }),
            }
          : input.provider === "railway"
            ? { scope: "openid email profile offline_access workspace:member", prompt: "consent" }
            : { scope: "api read_repository" }),
      code_challenge: digest(verifier),
      code_challenge_method: "S256",
    }))
      url.searchParams.set(key, value);
  }
  return { state, url: url.href };
}

async function exchange(
  provider: ConnectionOAuthProvider,
  fields: Record<string, string>,
  publicClientId?: string,
  manageDns = false,
  workerAccess?: string,
): Promise<TokenResponse> {
  const app =
    (provider === "oblien" || provider === "cloudflare") && publicClientId
      ? { clientId: publicClientId, clientSecret: undefined }
      : application(provider);
  if (!app)
    throw new AppError(
      "Reconnect after configuring the provider's OAuth application",
      503,
      "CONNECTION_OAUTH_UNAVAILABLE",
    );
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const body = new URLSearchParams(fields);
  if (provider === "oblien") body.set("resource", "https://api.oblien.com/v2");
  if (provider === "railway" || (provider === "cloudflare" && app.clientSecret))
    headers.Authorization = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;
  else {
    body.set("client_id", app.clientId);
    if (app.clientSecret) body.set("client_secret", app.clientSecret);
  }
  const result = await providerJson<TokenResponse>(new URL(tokenEndpoints[provider]), {
    method: "POST",
    headers,
    body: body.toString(),
  });
  if (
    typeof result.access_token !== "string" ||
    !result.access_token ||
    result.access_token.length > 16_384
  )
    throw new AppError(
      "The provider did not return a usable token. Reconnect.",
      502,
      "CONNECTION_TOKEN_INVALID",
    );
  if (
    provider !== "vercel" &&
    (((provider === "gitlab" || provider === "oblien") && !result.refresh_token) ||
      !Number.isFinite(result.expires_in) ||
      result.expires_in! <= 0 ||
      result.expires_in! > 31_536_000 ||
      (result.refresh_token !== undefined &&
        (typeof result.refresh_token !== "string" ||
          !result.refresh_token ||
          result.refresh_token.length > 16_384)))
  )
    throw new AppError(
      "The provider returned invalid token expiration information. Reconnect.",
      502,
      "CONNECTION_TOKEN_INVALID",
    );
  if (provider === "cloudflare") {
    const granted =
      result.scope === undefined
        ? undefined
        : typeof result.scope === "string"
          ? result.scope.split(" ")
          : [];
    const checkScope = fields.grant_type === "authorization_code" || granted !== undefined;
    const denied = workerAccess
      ? checkScope &&
        ((workerAccess !== "read" && workerAccess !== "deploy") ||
          !workerAccessGranted(workerAccess, granted))
      : (granted && !granted.includes("zone.read")) ||
        (manageDns && checkScope && !granted?.includes("dns.write"));
    if ((fields.grant_type === "authorization_code" && !result.refresh_token) || denied) {
      const refresh = result.refresh_token ?? fields.refresh_token;
      await revokeRejectedGrant(
        refresh ?? result.access_token,
        publicClientId,
        workerAccess
          ? "Cloudflare did not grant Worker access."
          : "Cloudflare did not grant the required zone access.",
        refresh ? "refresh_token" : "access_token",
      );
      throw new AppError(
        workerAccess ? "Authorize the requested account and Worker permissions in Cloudflare." :
        manageDns ? "Authorize DNS editing for the selected Cloudflare zones." : "Authorize zone discovery to connect Cloudflare.",
        403,
        "CONNECTION_ACCESS_DENIED",
      );
    }
  }
  if (provider === "digitalocean" && (
    (fields.grant_type === "authorization_code" && !result.refresh_token) ||
    ((fields.grant_type === "authorization_code" || result.scope !== undefined) &&
      !digitalOceanDnsScopes.every(scope => result.scope?.split(/[ ,]+/).includes(scope)))
  )) {
    await revokeDigitalOceanConnection(result.access_token);
    throw new AppError("Authorize domain management on DigitalOcean.", 403, "CONNECTION_ACCESS_DENIED");
  }
  if (provider === "oblien" && (typeof result.vm_id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(result.vm_id) ||
    typeof result.scope !== "string" || !["vm.read", "vm.runtime"].every(scope => result.scope!.split(" ").includes(scope)))) {
    await revokeOblienConnection(result.refresh_token!, publicClientId);
    throw new AppError("Authorize VM read and runtime access before connecting this VM.", 403, "SERVER_RUNTIME_CONSENT_REQUIRED");
  }
  return result;
}

function tokenSecrets(
  token: TokenResponse,
  previous: Record<string, string> = {},
): Record<string, string> {
  return {
    ...previous,
    apiToken: token.access_token!,
    ...(token.vm_id && { _vmPower: token.scope?.split(" ").includes("vm.power") ? "on" : "off" }),
    _authorization: "oauth",
    ...(typeof token.refresh_token === "string" ? { _refreshToken: token.refresh_token } : {}),
    ...(typeof token.expires_in === "number" && token.expires_in > 0
      ? { _expiresAt: String(Date.now() + token.expires_in * 1000) }
      : {}),
  };
}

export async function completeConnectionAuthorization(
  ctx: ExecutionContext,
  input: CompleteConnectionAuthorizationInput,
) {
  const key = digest(input.state);
  return createProvisionLock(`connection:authorization:${key}`).run(async () => {
    const store = await cacheStore<string>("connection-authorization");
    const stored = await store.get(key);
    if (!stored)
      throw new AppError(
        "Authorization expired or was already used. Connect again.",
        409,
        "CONNECTION_STATE_EXPIRED",
      );
    const state = JSON.parse(decrypt(stored)) as AuthorizationState;
    if (
      state.userId !== ctx.userId ||
      state.organizationId !== ctx.organizationId ||
      state.session !== digest(ctx.sessionId)
    )
      throw new AppError(
        "Complete this connection in the account and workspace that started it",
        403,
        "CONNECTION_STATE_MISMATCH",
      );
    // Burn before exchanging: an ambiguous network failure must never replay a code.
    await store.delete(key);
    if (await repos.credential.nameTaken(ctx.organizationId, state.provider, null, state.name))
      throw new ConflictError("A connection with this name already exists");
    const token = await exchange(state.provider, {
      code: input.code,
      redirect_uri: state.redirectUri,
      ...(state.provider !== "vercel"
        ? { grant_type: "authorization_code", code_verifier: state.verifier }
        : {}),
    }, state.publicClientId, state.dnsAccess === "manage", state.workerAccess);
    const publicFields: Record<string, string> = { authorization: "oauth" };
    if (state.dnsAccess) publicFields.dnsAccess = state.dnsAccess;
    if (state.provider === "railway") publicFields.tokenType = "oauth";
    if (state.provider === "vercel" && typeof token.team_id === "string")
      publicFields.teamId = token.team_id;
    if (state.provider === "digitalocean") {
      const email = accountEmail(token.info?.email, token.access_token, token.refresh_token);
      if (email) publicFields.email = email;
    }
    const secrets = tokenSecrets(
      token,
      state.provider === "gitlab" ? { _redirectUri: state.redirectUri } : state.publicClientId ? { _oauthPublicClient: state.publicClientId } : {},
    );
    if (state.provider === "oblien") {
      // The one-use code has already been spent. Keep the grant encrypted and
      // unusable until the VM's identity and namespace have both been verified.
      const refresh = secrets._refreshToken!;
      let pending: Awaited<ReturnType<typeof repos.credential.create>> | undefined;
      try {
        pending = await repos.credential.create({
          organizationId: ctx.organizationId, provider: "oblien", name: state.name, selector: null,
          publicFields: { ...publicFields, vmId: token.vm_id! }, secretsEnc: writeCredentialSecrets(secrets),
          status: "invalid", lastError: "VM verification is incomplete. Disconnect and authorize again.",
        });
        const { Oblien } = await import("@repo/adapters");
        const client = new Oblien({ token: secrets.apiToken, baseUrl: "https://api.oblien.com/v2" });
        const vm = await client.vm(token.vm_id!).get();
        if (vm.id !== token.vm_id) throw new ConflictError("The authorized VM changed. Connect again.");
        // The setup wizard reserves a unique placeholder until the owner selects
        // a VM. Preserve names explicitly entered in Connections.
        const generated = /^Oblien VM [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(state.name);
        const vmName = vm.name?.trim() || vm.id;
        const name = generated
          ? vmName.slice(0, 89) + " · " + state.name.slice(-8)
          : state.name;
        const saved = await repos.credential.update(ctx.organizationId, pending.id, {
          name,
          publicFields: { ...publicFields, vmId: vm.id, vmName: vm.name || vm.id, namespace: vm.namespace ?? "" },
          status: "active", lastError: null, lastVerifiedAt: new Date(),
        });
        if (!saved) throw new ConflictError("The connection was removed during authorization.");
        return sanitizeCredential(saved);
      } catch (error) {
        try {
          await revokeOblienConnection(refresh, state.publicClientId);
        } catch {
          throw new AppError("VM verification failed and Oblien could not confirm revocation. Revoke the grant in Oblien Connected applications.", 502, "CONNECTION_REVOCATION_PENDING");
        }
        if (pending) await repos.credential.remove(ctx.organizationId, pending.id);
        throw error;
      }
    }

    let failureStage = "Cloudflare zone verification failed.";
    try {
      if (state.provider === "cloudflare") {
        if (state.workerAccess) {
          failureStage = "Cloudflare Worker verification failed.";
          Object.assign(
            publicFields,
            await bindWorkerAccount(secrets.apiToken, state.workerAccess),
          );
        } else {
          await checkCloudflareZoneAccess(secrets.apiToken);
        }
      } else if (state.provider === "digitalocean") {
        const { digitaloceanRequest } = await import("../../lib/digitalocean-api");
        await digitaloceanRequest(secrets.apiToken, "/domains?per_page=1");
      } else if (state.provider === "gitlab") {
        const { verifyGitLabToken } = await import("../gitlab/client");
        await verifyGitLabToken(secrets.apiToken);
      } else {
        await verifyProviderAccess({ provider: state.provider, publicFields, secrets });
      }
      failureStage = "OpenShip could not save the Cloudflare connection.";
      return sanitizeCredential(
        await repos.credential.create({
          organizationId: ctx.organizationId,
          provider: state.provider,
          name: state.name,
          selector: null,
          publicFields,
          secretsEnc: writeCredentialSecrets(secrets),
          status: "active",
          lastVerifiedAt: new Date(),
        }),
      );
    } catch (error) {
      if (state.provider === "cloudflare")
        await revokeRejectedGrant(secrets._refreshToken, secrets._oauthPublicClient, failureStage);
      if (state.provider === "digitalocean") await revokeDigitalOceanConnection(secrets.apiToken);
      throw error;
    }
  });
}

/** Always resolve the selected connection by ID and organization. Never pick the
 * newest token for a provider; two connections can own entirely different teams. */
export async function getConnectionAccess<P extends ConnectionOAuthProvider>(
  organizationId: string,
  connectionId: string,
  accepts: (provider: string) => provider is P,
  options: { allowInvalid?: boolean } = {},
): Promise<ProviderAccess<P>> {
  return createProvisionLock(`connection:token:${organizationId}:${connectionId}`).run(() =>
    getLockedConnectionAccess(organizationId, connectionId, accepts, options));
}

/** Caller holds the connection token lock across its read and provider operation. */
export async function getLockedConnectionAccess<P extends ConnectionOAuthProvider>(
  organizationId: string, connectionId: string, accepts: (provider: string) => provider is P,
  options: { allowInvalid?: boolean } = {},
): Promise<ProviderAccess<P>> {
  const row = await repos.credential.findById(organizationId, connectionId);
  if (!row || !accepts(row.provider)) throw new NotFoundError("Connection", connectionId);
  let secrets = readCredentialSecrets(row);
  if (!secrets.apiToken || (row.status !== "active" && !options.allowInvalid))
    throw new AppError(
      "Reconnect this account to continue",
      409,
      "CONNECTION_RECONNECT_REQUIRED",
    );
  if (
    secrets._authorization === "oauth" &&
    secrets._expiresAt &&
    Number(secrets._expiresAt) <= Date.now() + 60_000
  ) {
    let next: TokenResponse;
    try {
      if (row.provider === "vercel" || !secrets._refreshToken) {
        throw new AppError(
          "This connection expired. Reconnect it.",
          409,
          "CONNECTION_RECONNECT_REQUIRED",
        );
      }
      next = await exchange(
        row.provider,
        {
          grant_type: "refresh_token",
          refresh_token: secrets._refreshToken,
          ...(row.provider === "gitlab" && { redirect_uri: secrets._redirectUri }),
        },
        secrets._oauthPublicClient,
        row.publicFields.dnsAccess === "manage",
        row.publicFields.workerAccess,
      );
    } catch (error) {
      if (
        row.provider === "cloudflare" &&
        error instanceof AppError &&
        (error.code === "CONNECTION_RECONNECT_REQUIRED" ||
          error.code === "CONNECTION_ACCESS_DENIED")
      ) {
        await repos.credential.recordVerification(row, {
          ok: false,
          reason: "Cloudflare access expired. Reconnect this account.",
        });
      }
      throw error;
    }
    if (row.provider === "oblien" && next.vm_id !== row.publicFields.vmId)
      throw new ConflictError("The authorized VM changed. Reconnect this server.");
    secrets = tokenSecrets(next, secrets);
    const updated = await repos.credential.update(organizationId, row.id, {
      secretsEnc: writeCredentialSecrets(secrets),
    });
    if (!updated) throw new NotFoundError("Connection", connectionId);
  }
  return { provider: row.provider, publicFields: row.publicFields, secrets };
}

async function revokeRejectedGrant(
  token: string,
  publicClientId: string | undefined,
  reason: string,
  tokenType: "access_token" | "refresh_token" = "refresh_token",
) {
  try {
    await revokeCloudflareConnection(token, publicClientId, tokenType);
  } catch {
    // diagnostics-ignore: upstream OAuth failures must never expose grant material.
    throw new AppError(
      `${reason} Revocation could not be confirmed. Revoke the grant in Cloudflare.`,
      502,
      "CONNECTION_REVOCATION_PENDING",
    );
  }
}

export function revokeDigitalOceanConnection(accessToken: string) {
  return providerJson<void>(new URL("https://cloud.digitalocean.com/v1/oauth/revoke"), {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: accessToken }).toString(),
  });
}

export async function revokeCloudflareConnection(
  token: string,
  publicClientId?: string,
  tokenType: "access_token" | "refresh_token" = "refresh_token",
) {
  const body = new URLSearchParams({ token, token_type_hint: tokenType });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (publicClientId) {
    body.set("client_id", publicClientId);
  } else {
    const app = application("cloudflare");
    if (!app)
      throw new AppError(
        "Configure the Cloudflare OAuth client to disconnect this grant.",
        503,
        "CONNECTION_OAUTH_UNAVAILABLE",
      );
    headers.Authorization = `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`;
  }
  await providerJson(new URL("https://dash.cloudflare.com/oauth2/revoke"), {
    method: "POST",
    headers,
    body: body.toString(),
  });
}

export async function revokeOblienConnection(token: string, publicClientId?: string) {
  const app = publicClientId ? { clientId: publicClientId, clientSecret: undefined } : application("oblien");
  if (!app) throw new AppError("Configure the registered Oblien application to disconnect this grant.", 503, "CONNECTION_OAUTH_UNAVAILABLE");
  await providerJson(new URL("https://api.oblien.com/v2/oauth/revoke"), {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, token_type_hint: "refresh_token", client_id: app.clientId, ...(app.clientSecret && { client_secret: app.clientSecret }) }).toString(),
  });
}

/** Migration callers can only resolve credentials owned by migration providers. */
export function getProviderAccess(organizationId: string, connectionId: string) {
  return getConnectionAccess(
    organizationId,
    connectionId,
    (id): id is MigrationProvider => id === "railway" || id === "vercel",
  );
}
