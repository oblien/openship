import { SECRET_STORE_PROVIDERS, secretStoreGrants, validSecretStoreGrant, digitalOceanDnsEnabled, cloudflareCanListZones, cloudflareDnsEnabled, cloudflareWorkersEnabled, isGoogleServiceAccountKey } from "@repo/core";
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
  AppError, COMPUTE_PROVIDERS, type ComputeProvider,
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
import { checkCloudflareZoneAccess, CloudflareApiError } from "../../lib/cloudflare-api";
import { checkCloudflareR2Access } from "../backup-destinations/cloudflare/r2";
import { cloudflareBilling } from "../billing/cloudflare/billing";
import { safeFetch, type SafeFetchOptions, type SafeFetchResponse } from "../../lib/safe-fetch";
import { readRegistryToken, trustedRegistryRealm } from "../../lib/registry-auth";
import { verifyProviderAccess, type MigrationProvider } from "./provider-api";
import { accountEmail, cloudflareUserEmail } from "./account-identity";

/** Reasons are redacted and may be shown to the operator. */
export type VerifyResult =
  | { ok: true; unverifiedReason?: string; email?: string; billingScope?: string }
  | { ok: false; reason?: string; credentialRejected?: boolean };

/** Secrets as decrypted, keyed by the provider's field keys. */
export type CredentialSecrets = Record<string, string>;

type Verifier = (args: {
  organizationId?: string;
  selector: string | null;
  publicFields: Record<string, string>;
  secrets: CredentialSecrets;
  cloudflareChecks?: ReturnType<typeof cloudflareServiceChecks>;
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

// For a multi-service token, billing access is checked on import. Only a
// billing-only token needs billing history to verify the connection itself.
function cloudflareBillingOnly(fields: Record<string, string>) {
  return fields.authorization !== "oauth" && fields.readBilling === "on" &&
    fields.verifyR2 !== "on" && !cloudflareWorkersEnabled(fields) && !cloudflareCanListZones(fields);
}

/** A saved token only needs a new probe for a newly requested service or account. */
export function cloudflareServiceChecks(fields: Record<string, string>, previous?: Record<string, string>) {
  const billing = cloudflareBillingOnly(fields) && (!previous || !cloudflareBillingOnly(previous) ||
    fields.accountId !== previous.accountId);
  return {
    ...(billing && { billing: true }),
    zones: cloudflareCanListZones(fields) && (!previous || !cloudflareCanListZones(previous) ||
      (cloudflareDnsEnabled(fields) && !cloudflareDnsEnabled(previous))),
    workers: cloudflareWorkersEnabled(fields) && (!previous || !cloudflareWorkersEnabled(previous) ||
      fields.accountId !== previous.accountId),
    backups: fields.verifyR2 === "on" && (previous?.verifyR2 !== "on" || fields.accountId !== previous.accountId),
  };
}

const verifyCloudflare: Verifier = async ({ secrets, publicFields, cloudflareChecks }) => {
  const apiToken = secrets.apiToken ?? "";
  if (!apiToken) return { ok: false, reason: "An API token is required." };
  if (publicFields.authorization === "oauth" && publicFields.workerAccess) {
    const { verifyWorkerInventory, authorizedAccounts } = await import("./cloudflare/oauth");
    try {
      if (publicFields.accountId) await verifyWorkerInventory(apiToken, publicFields.accountId);
      else await authorizedAccounts(apiToken);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        credentialRejected: error instanceof CloudflareApiError && error.providerStatus === 401,
        reason: "Could not verify Cloudflare Worker access.",
      };
    }
  }
  const checks = cloudflareChecks ?? cloudflareServiceChecks(publicFields);
  if (!Object.values(checks).some(Boolean))
    return { ok: false, credentialRejected: false, reason: "Choose a Cloudflare service to verify this token." };
  let service = "list zones";
  try {
    if (checks.billing) {
      service = "read billing history in the selected account";
      await cloudflareBilling(publicFields.accountId, apiToken).verify();
    }
    if (checks.zones) await checkCloudflareZoneAccess(apiToken);
    if (checks.workers) {
      service = "access Workers in the selected account";
      const { cloudflareWorkerAccount } = await import("../compute/cloudflare/workers");
      await cloudflareWorkerAccount(publicFields.accountId, apiToken).verify();
    }
    if (checks.backups) {
      service = "list R2 buckets in the selected account";
      await checkCloudflareR2Access(publicFields.accountId, apiToken);
    }
    const email = await cloudflareUserEmail(apiToken);
    return email ? { ok: true, email } : { ok: true };
  } catch (error) {
    // diagnostics-ignore: Only the classified verification result can leave this boundary. Responses may contain tokens.
    if (error instanceof CloudflareApiError && error.providerStatus === 401)
      return { ok: false, credentialRejected: true, reason: "Cloudflare rejected the token. Check its value or expiry." };
    const reason = error instanceof CloudflareApiError && error.providerStatus === 403
      ? `Cloudflare denied permission to ${service} with this token.`
      : error instanceof AppError && error.code === "COMPUTE_WORKER_SUBDOMAIN" ? error.message
      : `Could not ${service} in Cloudflare. Try again.`;
    return { ok: false, credentialRejected: false, reason };
  }
};

/** A DNS-only token must not need account:read. Write scopes are checked on use. */
const verifyDigitalOcean: Verifier = async ({ secrets, publicFields }) => {
  const apiToken = secrets.apiToken ?? "";
  if (!apiToken) return { ok: false, reason: "An API token is required." };
  if (!digitalOceanDnsEnabled(publicFields)) {
    if (publicFields.readBilling !== "on") return { ok: false, reason: "Select DNS or billing for this connection." };
    try {
      const { digitalOceanBilling } = await import("../billing/digitalocean/billing");
      const billing = await digitalOceanBilling(apiToken);
      await billing.verify();
      return { ok: true, billingScope: billing.scope };
    } catch (error) {
      // diagnostics-ignore: Expose permission status without echoing tokens or API payloads.
      return {
        ok: false,
        reason: (error instanceof DigitalOceanApiError && [401, 403].includes(error.providerStatus)) ||
          (error instanceof AppError && error.statusCode === 403)
          ? "Grant account:read and billing:read to this DigitalOcean team token."
          : "DigitalOcean could not verify team billing. Try again.",
      };
    }
  }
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

/** These reasons reach both the form and stored verification results. Never forward SDK error messages. */
function awsVerificationReason(error: unknown): string {
  if (error instanceof AppError && error.code) {
    switch (error.code) {
      case "COMPUTE_ROLE_TRUST":
      case "AWS_ACCOUNT_POLICY":
      case "COMPUTE_AWS_INPUT":
      case "COMPUTE_ZONE_ACCESS":
      case "COMPUTE_PLACEMENT_UNAVAILABLE":
      case "COMPUTE_AUTH":
        return error.message;
    }
  }
  switch (error instanceof Error ? error.name : undefined) {
    case "CredentialsProviderError":
      return env.OPENSHIP_AWS_PROVISIONER_ROLE_ARN
        ? "OpenShip could not load credentials for its configured AWS role. Ask the OpenShip administrator to check the host’s AWS identity."
        : "This host has no AWS credentials. Choose Cloud Shell and paste the workspace credentials printed by the setup command, or enter your source credentials here.";
    case "ExpiredToken":
    case "ExpiredTokenException":
      return "The AWS source session has expired. Refresh the credentials on the OpenShip host or enter a fresh access key ID, secret access key and session token.";
    case "InvalidClientTokenId":
    case "UnrecognizedClientException":
    case "SignatureDoesNotMatch":
      return "AWS rejected the source credentials. Check that the access key ID and secret access key belong together. For temporary credentials, include their matching session token.";
    case "AccessDenied":
    case "AccessDeniedException":
      return "AWS denied sts:AssumeRole. Check that the source identity can assume this deployment role and that the role trusts it with this workspace’s external ID.";
    default:
      return "OpenShip could not complete AWS role verification. Retry and check connectivity to AWS STS if the issue persists.";
  }
}

const VERIFIERS: Record<string, Verifier> = {
  ...Object.fromEntries(SECRET_STORE_PROVIDERS.map(provider => [provider, async (args: Parameters<Verifier>[0]) => {
    const grants = secretStoreGrants(args.publicFields.grants ?? "");
    if (!grants.every(validSecretStoreGrant))
      return { ok: false, reason: "Specify exact OpenShip project ID/environment pairs." };
    try {
      const { openSecretStore } = await import("../external-secrets/provider");
      await openSecretStore(provider, args.selector, args.publicFields, args.secrets);
      return { ok: true };
    } catch {
      // diagnostics-ignore: provider responses and tokens must never enter diagnostics.
      return { ok: false, reason: "Could not authenticate to the secret store. Check its HTTPS origin and machine credentials." };
    }
  }])),
  oblien: async ({ publicFields, secrets }) => {
    const { Oblien, OblienError } = await import("@repo/adapters");
    if (publicFields.authorization !== "oauth" || !publicFields.vmId || !secrets.apiToken)
      return { ok: false, reason: "Reconnect this VM through Oblien." };
    try {
      const vm = await new Oblien({ token: secrets.apiToken, baseUrl: "https://api.oblien.com/v2" }).vm(publicFields.vmId).get();
      return vm.id === publicFields.vmId && (vm.namespace ?? "") === publicFields.namespace
        ? { ok: true } : { ok: false, reason: "The authorized VM changed." };
    } catch (error) {
      if (error instanceof OblienError && [401, 403, 404].includes(error.status ?? 0))
        return { ok: false, reason: "Access to the authorized VM is unavailable. Reconnect in Oblien." };
      observeCaughtError(error, "platform/engine/modules/credentials/verify");
      return { ok: true, unverifiedReason: "Oblien could not be reached. Retry verification." };
    }
  },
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
  ...Object.fromEntries(Object.entries(COMPUTE_PROVIDERS).map(([id, descriptor]) => [
    descriptor.credential, async (args: Parameters<Verifier>[0]): Promise<VerifyResult> => {
      if (!args.organizationId) return { ok: false, reason: "Select an organization." };
      try {
        const { cloudAccount } = await import("./cloud-account");
        await cloudAccount(id as ComputeProvider, args.organizationId, args.publicFields, args.secrets).verify();
        if (id === "gcp") {
          // Google has authenticated this exact service account. Only retain its public principal.
          const key: unknown = JSON.parse(args.secrets.serviceAccountKey);
          if (isGoogleServiceAccountKey(key)) return { ok: true, email: accountEmail(key.client_email) };
        }
        return { ok: true };
      } catch (err) {
        // diagnostics-ignore: Return a sanitized verification result. Provider error bodies may contain credentials.
        if (err instanceof AppError && ((id === "gcp" && err.code?.startsWith("COMPUTE_GCP_")) || (id === "azure" && err.code === "COMPUTE_AZURE_OWNER")))
          return { ok: false, reason: err.message };
        if (id === "aws") {
          const placementOnly = err instanceof AppError &&
            (err.code === "COMPUTE_ZONE_ACCESS" || err.code === "COMPUTE_PLACEMENT_UNAVAILABLE");
          return { ok: false, reason: awsVerificationReason(err), ...(placementOnly && { credentialRejected: false }) };
        }
        return { ok: false, reason: `${descriptor.label} could not verify this connection. Check its account, credentials and permissions.` };
      }
    }
  ])),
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
  args: Parameters<Verifier>[0],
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
