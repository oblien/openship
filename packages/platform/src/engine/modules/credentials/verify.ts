/**
 * "Does this credential actually work?" — asked before it is stored, and again on demand.
 *
 * Verifying up front is the convention the DNS slice already set, for the reason its own
 * comment gives: a credential that was never valid is worse than none, because it
 * silently owns the lookup for every consumer that matches it. A registry login that
 * cannot authenticate would take over every pull from that host and turn a working
 * anonymous pull into a failing authenticated one.
 *
 * One verifier per provider, dispatched by id. A provider with no verifier is a
 * programming error, not a runtime condition — `verifyCredential` refuses rather than
 * quietly storing something unproven.
 *
 * REDACTION: a verifier's `reason` reaches the operator and the `credential.last_error`
 * column. It may name what failed (401, host unreachable, DNS token lacks Zone:Read) and
 * must never carry the credential, a prefix of it, or a provider response body — those
 * routinely echo the request, and a body pasted into a support thread is a leaked secret.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import {
  safeErrorMessage,
  normalizeGitInstanceUrl,
  GITEA_PROVIDER,
  GITLAB_PROVIDER,
  type InstanceGitProvider,
  DOCKER_HUB_REGISTRY,
  type CredentialProvider,
} from "@repo/core";
import { env } from "../../config/env";
import { instanceRequest, isInstanceStatus } from "../git/instance-client";
import { DigitalOceanApiError, digitaloceanRequest } from "../../lib/digitalocean-api";
import { safeFetch, type SafeFetchOptions, type SafeFetchResponse } from "../../lib/safe-fetch";
import { readRegistryToken, trustedRegistryRealm } from "../../lib/registry-auth";
import { verifyProviderAccess, type MigrationProvider } from "./provider-api";

/** Reasons are redacted and may be shown to the operator. */
export type VerifyResult =
  | { ok: true; unverifiedReason?: string }
  | { ok: false; reason?: string; credentialRejected?: boolean };

/** Secrets as decrypted, keyed by the provider's field keys. */
export type CredentialSecrets = Record<string, string>;

type Verifier = (args: {
  selector: string | null;
  publicFields: Record<string, string>;
  secrets: CredentialSecrets;
}) => Promise<VerifyResult>;

/** Bound so a hostile or misconfigured registry cannot hang a settings request. */
const VERIFY_TIMEOUT_MS = 10_000;

/** Classify transport failures without returning URLs, certificate details, or secrets. */
function registryConnectionFailure(target: string, error: unknown): VerifyResult {
  let cause = error;
  for (let depth = 0; depth < 4 && cause && typeof cause === "object"; depth++) {
    const { code, cause: nested } = cause as { code?: unknown; cause?: unknown };
    if (
      typeof code === "string" &&
      /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_VERIFY_LEAF_SIGNATURE$|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?$)/.test(
        code,
      )
    ) {
      return {
        ok: false,
        reason: `${target} failed TLS certificate verification. Check its hostname, certificate expiry, and the CA trusted by the Openship API.`,
      };
    }
    cause = nested;
  }
  const detail = safeErrorMessage(error).toLowerCase();
  const why =
    detail.includes("aborted") || detail.includes("timed out")
      ? "timed out"
      : "could not be reached";
  return {
    ok: false,
    reason: `${target} ${why}. Check the host and that this machine can reach it.`,
  };
}

async function fetchWithTimeout(
  url: string,
  options: Pick<SafeFetchOptions, "headers" | "sameOriginRedirectsOnly"> = {},
): Promise<SafeFetchResponse> {
  return safeFetch(url, {
    ...options,
    timeoutMs: VERIFY_TIMEOUT_MS,
    // A self-hosted operator may intentionally verify a LAN/loopback registry.
    // The multi-tenant control plane must never let an org admin use this probe
    // to reach its private network. safeFetch also pins DNS and re-validates
    // every redirect before connecting.
    allowHttp: !env.CLOUD_MODE,
    allowPrivate: !env.CLOUD_MODE,
    maxRedirects: 3,
  });
}

/**
 * The registry a `docker.io` credential must actually be checked against.
 *
 * `docker.io` is the name in an image reference, not a host that serves the v2 API —
 * requests go to `registry-1.docker.io`. Verifying against `docker.io` itself fails for
 * reasons that have nothing to do with the credential.
 */
function verifyHostFor(registry: string): string {
  return registry === DOCKER_HUB_REGISTRY ? "registry-1.docker.io" : registry;
}

/**
 * Container registry, via the Distribution v2 handshake.
 *
 * `GET /v2/` is the standard capability probe. Three answers matter:
 *   200 — the registry is reachable, but its login is still unverified.
 *   401 + `WWW-Authenticate: Bearer realm=…` — the modern flow: exchange basic auth at
 *         the realm for a token. This is what ghcr.io, Docker Hub and ECR do, and it is
 *         the only step that actually proves the credential.
 *   401 + `WWW-Authenticate: Basic` — older registries: retry /v2/ with basic auth.
 */
const verifyDockerRegistry: Verifier = async ({ selector, publicFields, secrets }) => {
  const registry = selector;
  if (!registry) return { ok: false, reason: "No registry host was given." };
  const username = publicFields.username ?? "";
  const password = secrets.secret ?? "";
  if (!username || !password) return { ok: false, reason: "Username and secret are required." };

  const basic = Buffer.from(`${username}:${password}`).toString("base64");
  const host = verifyHostFor(registry);
  // http only for a loopback registry, which cannot have a public certificate.
  const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? "http" : "https";
  const base = `${scheme}://${host}`;
  const registryEndpoint = `${base}/v2/`;

  let probe: SafeFetchResponse;
  try {
    probe = await fetchWithTimeout(registryEndpoint, { sameOriginRedirectsOnly: true });
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/credentials/verify");
    return registryConnectionFailure(registry, err);
  }

  if (probe.status === 200) {
    // The registry answered without demanding auth. The credential is unproven — but it
    // is also unnecessary here, and refusing to store it would be wrong for a registry
    // that only requires auth on private repositories.
    return {
      ok: true,
      unverifiedReason: `${registry} allows anonymous access to its registry endpoint. This check could not verify the saved login.`,
    };
  }

  const challenge = probe.headers["www-authenticate"] ?? "";
  const bearer = /^bearer/i.test(challenge);
  let loginEndpoint = registryEndpoint;

  if (bearer) {
    const realm = /realm="([^"]+)"/i.exec(challenge)?.[1];
    const service = /service="([^"]+)"/i.exec(challenge)?.[1];
    if (!realm) return { ok: false, reason: `${registry} asked for a token but named no realm.` };
    let url: URL;
    try {
      url = trustedRegistryRealm(base, realm);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/credentials/verify");
      return {
        ok: false,
        reason: `${registry} requested credentials at an untrusted authentication endpoint. Configure authentication on the registry origin.`,
      };
    }
    if (service) url.searchParams.set("service", service);
    // Verify the login independently of repository grants.
    url.searchParams.delete("scope");
    loginEndpoint = url.toString();
  } else if (!/^basic/i.test(challenge)) {
    return {
      ok: false,
      reason: `${registry} answered ${probe.status} and did not offer a login method Openship understands.`,
    };
  }

  try {
    // A different origin would receive no credentials, so its response cannot
    // prove whether the saved login works.
    const login = await fetchWithTimeout(loginEndpoint, {
      headers: { authorization: `Basic ${basic}` },
      sameOriginRedirectsOnly: true,
    });
    if (login.status === 200) {
      if (!bearer || readRegistryToken(await login.text())) {
        return { ok: true };
      }
      return { ok: false, reason: `${registry} did not return a registry token.` };
    }
    // A 403 can be a policy refusal even when the credentials are valid.
    if (login.status === 401) {
      return {
        ok: false,
        credentialRejected: true,
        reason: `${registry} rejected these credentials.`,
      };
    }
    const action = bearer ? "issuing a token" : "checking credentials";
    return { ok: false, reason: `${registry} answered ${login.status} when ${action}.` };
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/credentials/verify");
    return registryConnectionFailure(bearer ? `${registry}'s token endpoint` : registry, err);
  }
};

/**
 * Cloudflare, via the token self-verify endpoint.
 *
 * Deliberately the same check the DNS provider's own preflight makes, so a token stored
 * here behaves identically to one stored the old way. Reusing that module directly would
 * pull the whole DNS provider graph into settings; this is one documented request.
 */
const verifyCloudflare: Verifier = async ({ secrets, publicFields }) => {
  const apiToken = secrets.apiToken ?? "";
  if (!apiToken) return { ok: false, reason: "An API token is required." };
  try {
    const path =
      publicFields.authorization === "oauth" || publicFields.dnsAccess === "discovery"
        ? "/zones?status=active&per_page=1"
        : "/user/tokens/verify";
    const res = await fetchWithTimeout(`https://api.cloudflare.com/client/v4${path}`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    if (res.status === 200) return { ok: true };
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: "Cloudflare rejected this token." };
    }
    return { ok: false, credentialRejected: false, reason: `Cloudflare answered ${res.status}.` };
  } catch (diagnosticFailure) {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/credentials/verify");
    return { ok: false, credentialRejected: false, reason: "Cloudflare could not be reached." };
  }
};

/** A DNS-only token must not need account:read. Write scopes are checked on use. */
const verifyDigitalOcean: Verifier = async ({ secrets }) => {
  const apiToken = secrets.apiToken ?? "";
  if (!apiToken) return { ok: false, reason: "An API token is required." };
  try {
    await digitaloceanRequest(apiToken, "/domains?per_page=1");
    return { ok: true };
  } catch (error) {
    // diagnostics-ignore: verification returns a sanitized verdict without logging credentials.
    return {
      ok: false,
      reason:
        error instanceof DigitalOceanApiError && [401, 403].includes(error.providerStatus)
          ? "DigitalOcean rejected this token. It needs domain read, create, update and delete scopes."
          : "DigitalOcean could not verify this connection. Try again.",
    };
  }
};

/** Never invalidate a saved Git token on a transport failure or a malformed response. */
async function verifyGitAccess(provider: InstanceGitProvider, list: () => Promise<unknown>): Promise<VerifyResult> {
  try {
    if (Array.isArray(await list())) return { ok: true };
  } catch (error) {
    // diagnostics-ignore: upstream bodies may contain credentials. Report only the verdict.
    if (isInstanceStatus(error, 401, 403)) {
      return {
        ok: false,
        credentialRejected: true,
        reason: `${provider.name} denied access. Check the token and its repository permissions.`,
      };
    }
  }
  return {
    ok: false,
    credentialRejected: false,
    reason: `Could not verify ${provider.name} access. Check the instance URL and try again.`,
  };
}

const VERIFIERS: Record<string, Verifier> = {
  gitlab: async ({ secrets, publicFields, selector }) => {
    if (publicFields.authorization === "host-cli") {
      const { resolveGlabToken } = await import("../gitlab/cli");
      await resolveGlabToken(secrets.glabUserId);
      return { ok: true };
    }
    if (!secrets.apiToken) return { ok: false, reason: "A GitLab access token is required." };
    const { verifyGitLabToken } = await import("../gitlab/client");
    return verifyGitAccess(GITLAB_PROVIDER, () => verifyGitLabToken(secrets.apiToken, selector ?? undefined));
  },
  gitea: async ({ secrets, selector }) => {
    if (!selector || !secrets.apiToken)
      return { ok: false, reason: "A Gitea URL and access token are required." };
    return verifyGitAccess(GITEA_PROVIDER, () => {
      const request = instanceRequest(GITEA_PROVIDER, {
        origin: selector,
        token: secrets.apiToken,
        source: "token",
      });
      return request("user/repos", { limit: "1" });
    });
  },
  "docker-registry": verifyDockerRegistry,
  cloudflare: verifyCloudflare,
  digitalocean: verifyDigitalOcean,
  ...Object.fromEntries(
    (["railway", "vercel"] as const).map((provider) => [
      provider,
      async (args: Parameters<Verifier>[0]) => {
        try {
          await verifyProviderAccess({ provider: provider as MigrationProvider, ...args });
          return { ok: true };
        } catch {
          // diagnostics-ignore: return the credential verification verdict; upstream failures may contain secrets and must not be logged raw.
          return {
            ok: false,
            reason: `${provider === "railway" ? "Railway" : "Vercel"} could not verify this connection. Check its token, scope and workspace or team ID.`,
          };
        }
      },
    ]),
  ),
};

/** True when this provider can be checked — a provider without one cannot be stored. */
export function hasVerifier(providerId: string): boolean {
  return providerId in VERIFIERS;
}

export async function verifyCredentialValues(
  provider: CredentialProvider,
  args: {
    selector: string | null;
    publicFields: Record<string, string>;
    secrets: CredentialSecrets;
  },
): Promise<VerifyResult> {
  if (provider.capability === "git" && args.selector && !normalizeGitInstanceUrl(args.selector))
    return {
      ok: false,
      reason: "Enter an HTTPS instance URL without a path, credentials, query or fragment.",
    };
  const verifier = VERIFIERS[provider.id];
  if (!verifier) {
    return { ok: false, reason: `Openship cannot verify ${provider.label} credentials yet.` };
  }
  try {
    return await verifier(args);
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/credentials/verify");
    // A verifier bug must not be reported as "your credential is bad".
    return { ok: false, reason: `Verification failed unexpectedly: ${safeErrorMessage(err)}` };
  }
}
