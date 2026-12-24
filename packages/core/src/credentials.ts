/**
 * The catalogue of third-party credentials Openship can hold, and the rules that make
 * ONE table and ONE settings screen serve all of them.
 *
 * Openship needs other people's secrets for several unrelated jobs — write a DNS record,
 * pull a private image, push a backup — and each one grew its own storage, its own
 * verify flow and its own form. `dns_credential` holds a single token column; a backup
 * destination inlines FIVE encrypted columns; a notification channel keeps its own. Same
 * `enc1:` envelope in each, three shapes, three UIs, and no way to reuse one S3 key for
 * two features.
 *
 * WHAT IS UNIFIED, AND WHAT DELIBERATELY IS NOT. The unit here is the CREDENTIAL, not
 * the thing that uses it. A backup destination is a place (bucket, path, retention); a
 * DNS zone is a zone; a notification channel is a route. Each keeps its own row and
 * REFERENCES a credential. Folding those into this table would drown their real config
 * — and the reuse ("one Cloudflare token, every zone") is the actual win, not the
 * smaller number of screens.
 *
 * ALSO NOT HERE: `personal_access_token`. Those are INBOUND — somebody authenticating to
 * Openship — with different scoping and revocation. Same word "token", opposite
 * direction; one screen for both would be the confusing kind of tidy.
 *
 * HOW A PROVIDER IS ADDED: an entry below. The field list drives the storage split
 * (`type: "secret"` → the encrypted envelope, everything else → readable columns), the
 * form the dashboard renders, and the validation both sides run — so a new provider
 * cannot arrive with a form that disagrees with what the server stores. `as const
 * satisfies` makes a malformed entry a COMPILE error rather than a runtime surprise on
 * the settings page.
 */

import { normalizeGitInstanceUrl, gitProviderDefinition } from "./git-providers";
import { CLOUD_ACCOUNTS, CLOUD_ACCOUNT_DNS_GRANT, cloudBackupProviderForCredential, digitalOceanDnsEnabled } from "./providers/accounts";
import { cloudflareCanListZones, cloudflareDnsEnabled, cloudflareWorkersEnabled } from "./providers/cloudflare/account";
import { COMPUTE_PROVIDERS } from "./compute/destinations";
import { normalizeRegistryHost } from "./image-ref";

/** What a credential is FOR. Consumers ask by capability, never by provider id. */
export const CREDENTIAL_CAPABILITIES = ["image-pull", "dns", "migration", "git", "server", "secret-store", "backup"] as const;
export type CredentialCapability = (typeof CREDENTIAL_CAPABILITIES)[number];

export const ROUTING_DNS_PROVIDERS = ["cloudflare", "digitalocean"] as const;
export type RoutingDnsProvider = (typeof ROUTING_DNS_PROVIDERS)[number];
export const routingDnsSupportsApexCname: Record<RoutingDnsProvider, boolean> = { cloudflare: true, digitalocean: false };
export function isRoutingDnsProvider(id: string): id is RoutingDnsProvider {
  return ROUTING_DNS_PROVIDERS.some(provider => provider === id);
}

export const CONNECTION_OAUTH_PROVIDERS = [
  "railway",
  "vercel",
  "gitlab",
  "oblien",
  ...ROUTING_DNS_PROVIDERS,
] as const;
export type ConnectionOAuthProvider = (typeof CONNECTION_OAUTH_PROVIDERS)[number];
export const CONNECTION_OAUTH_TTL_SECONDS = 600;

export const connectionAuthorizationLifetime = (provider: ConnectionOAuthProvider) =>
  provider === "oblien" ? 3600 : CONNECTION_OAUTH_TTL_SECONDS;

/** Usable for zone discovery only, including a manually supplied discovery token. */
export function cloudflareDiscoveryOnly(provider: string, fields: Record<string, string>): boolean {
  return provider === "cloudflare" && cloudflareCanListZones(fields) && !cloudflareDnsEnabled(fields);
}

export function supportsConnectionOAuth(provider: string): provider is ConnectionOAuthProvider {
  return CONNECTION_OAUTH_PROVIDERS.some((id) => id === provider);
}

export type CredentialFieldType = "text" | "secret" | "select";

export interface CredentialField {
  /** Key inside `publicFields` (text/select) or the encrypted envelope (secret). */
  readonly key: string;
  readonly label: string;
  readonly type: CredentialFieldType;
  readonly permission?: boolean;
  /** Value selected for this permission when connecting with full OpenShip access. */
  readonly fullAccessValue?: string;
  /** Input appearance only; secret fields still use encrypted storage. */
  readonly inputType?: "text" | "password";
  readonly required?: boolean;
  readonly placeholder?: string;
  /** One line under the input. Keep it about what to paste, not marketing. */
  readonly help?: string;
  /** `select` only. */
  readonly options?: readonly { readonly value: string; readonly label: string }[];
}

/**
 * The resource a credential applies to, when one credential per provider is not enough.
 *
 * A registry login is meaningless without knowing WHICH registry, so `docker-registry`
 * has one. A Cloudflare API token is org-wide and addresses every zone it can see, so
 * `cloudflare` has none — and `selector` stays null there rather than being filled with
 * a placeholder nobody reads.
 */
export interface CredentialSelector {
  readonly label: string;
  readonly placeholder?: string;
  readonly help?: string;
  /** True when a credential of this provider cannot be saved without one. */
  readonly required: boolean;
}

export interface CredentialProvider {
  readonly id: string;
  readonly label: string;
  readonly capability: CredentialCapability;
  /** Additional services enabled by an explicit public account setting. */
  readonly optionalCapabilities?: readonly {
    readonly capability: CredentialCapability;
    readonly field: string;
    readonly value: string;
  }[];
  /** Groups related credentials in Settings without changing their grants. */
  readonly integration?: {
    readonly id: string;
    readonly section: "cloud" | "other";
    readonly label?: string;
  };
  /**
   * Devicon SLUG for the brand logo — not a URL.
   *
   * A slug because core must stay free of both a CDN literal per provider and any icon
   * component: the dashboard builds the URL from the same devicon base `STACK_ICONS` uses
   * and falls back to a generic key glyph when the image does not load, so a provider
   * whose logo devicon lacks still renders.
   */
  readonly icon: string;
  readonly selector: CredentialSelector | null;
  readonly fields: readonly CredentialField[];
  /** One sentence in the picker: what holding this lets Openship do. */
  readonly summary: string;
  /** Public trust parameters for setup in this organization’s AWS account. */
  readonly awsTrust?: { readonly externalId: string; readonly principalArn?: string };
  /** Connection methods available to this caller on this controller. */
  readonly authorization?: {
    readonly available: boolean;
    readonly desktopAvailable?: boolean;
    readonly workerAccess?: "read" | "deploy" | "off";
    readonly hostCli?: boolean;
  };
}

/**
 * Every provider. Adding one is an entry here plus a verify function on the server.
 *
 * `satisfies` (not `:`) keeps the literal types, so `CREDENTIAL_PROVIDERS[n].id` stays a
 * union of the real ids instead of widening to `string` — a typo in a consumer is then a
 * compile error too.
 */
const managedDnsField = (service: string) => ({ key: CLOUD_ACCOUNT_DNS_GRANT.field, label: `DNS (${service})`, type: "select", permission: true, fullAccessValue: CLOUD_ACCOUNT_DNS_GRANT.value,
  options: [{ value: "off", label: "Configure separately" }, { value: CLOUD_ACCOUNT_DNS_GRANT.value, label: "Manage records in this account" }] } as const);

/** Without an account this describes the catalog. With one it respects the optional DNS grant. */
export function credentialSupportsCapability(
  provider: CredentialProvider,
  capability: CredentialCapability,
  publicFields?: Readonly<Record<string, string>>,
) {
  if (capability === "backup") return !!cloudBackupProviderForCredential(provider.id, publicFields);
  if (provider.id === "digitalocean" && capability === "dns" && publicFields) return digitalOceanDnsEnabled(publicFields);
  if (provider.id === "cloudflare" && publicFields) {
    if (capability === "dns") return cloudflareDnsEnabled(publicFields);
    if (capability === "server") return cloudflareWorkersEnabled(publicFields);
  }
  return provider.capability === capability || !!provider.optionalCapabilities?.some(
    (grant) => grant.capability === capability &&
      (publicFields === undefined || publicFields[grant.field] === grant.value),
  );
}

function administratorAccess(label: string, help: string) {
  return {
    key: "administratorAccess",
    label,
    help,
    type: "select",
    permission: true,
    fullAccessValue: "on",
    options: [
      { value: "off", label: "Limited access" },
      { value: "on", label },
    ],
  } as const;
}

const providerBillingField = { key: "readBilling", label: "Provider billing", type: "select", permission: true, fullAccessValue: "on",
  help: "Allow workspace administrators to import provider charges for this account. Billing access must also be granted by the provider.",
  options: [{ value: "off", label: "Off" }, { value: "on", label: "Allow billing imports" }] } as const;

const vaultOrigin = { label: "HTTPS origin", required: true, placeholder: "https://vault.example.com" };
const vaultGrants = { key: "grants", label: "Allowed project environments", type: "text",
  help: "Grant access only to environments that may use this identity." } as const;

const cloudflareIntegration = { id: "cloudflare", section: "cloud", label: "Cloudflare" } as const;

export const CREDENTIAL_PROVIDERS = [
  { id: "openbao", label: "OpenBao", icon: "openbao", capability: "secret-store", selector: vaultOrigin,
    summary: "Read runtime secrets from an OpenBao KV v2 mount.",
    fields: [
      vaultGrants,
      { key: "mount", label: "KV v2 mount", type: "text", required: true, placeholder: "secret" },
      { key: "roleId", label: "AppRole role ID", type: "text", required: true },
      { key: "secretId", label: "AppRole secret ID", type: "secret", required: true },
    ] },
  { id: "infisical", label: "Infisical", icon: "infisical", capability: "secret-store", selector: { ...vaultOrigin, placeholder: "https://us.infisical.com" },
    summary: "Read runtime secrets through an Infisical machine identity.",
    fields: [
      vaultGrants,
      { key: "project", label: "Infisical project ID", type: "text", required: true },
      { key: "environment", label: "Infisical environment slug", type: "text", required: true },
      { key: "clientId", label: "Machine identity client ID", type: "text", required: true },
      { key: "clientSecret", label: "Machine identity client secret", type: "secret", required: true },
    ] },
  {
    id: CLOUD_ACCOUNTS.aws.credential, label: CLOUD_ACCOUNTS.aws.label, integration: { id: "aws", section: "cloud" }, capability: "server", icon: "amazonwebservices", selector: null,
    optionalCapabilities: [CLOUD_ACCOUNT_DNS_GRANT],
    summary: "Connect an AWS account to manage its services from OpenShip.",
    fields: [
      administratorAccess("AWS administrator access", "Grant the workspace role access to all AWS services, including services OpenShip does not manage yet."),
      managedDnsField("Route 53"), { ...providerBillingField, help: "Read spend and invoice summaries for this AWS account." },
      { key: "roleArn", label: "Deployment role ARN", type: "text", required: true, placeholder: "arn:aws:iam::123456789012:role/OpenShipDeployment" },
      { key: "defaultRegion", label: "Default region", type: "text", placeholder: COMPUTE_PROVIDERS.aws.region, help: "OpenShip starts server setup in this region." },
      { key: "accessKeyId", label: "Source access key ID", type: "secret", help: "Leave both keys empty to use the controller’s AWS identity." },
      { key: "secretAccessKey", label: "Source secret access key", type: "secret" },
      { key: "sessionToken", label: "Source session token", type: "secret" },
    ],
  },
  {
    id: CLOUD_ACCOUNTS.gcp.credential, label: CLOUD_ACCOUNTS.gcp.label, integration: { id: "gcp", section: "cloud" }, capability: "server", icon: "googlecloud", selector: null,
    summary: "Create and manage Compute Engine servers in a Google Cloud project.",
    fields: [
      administratorAccess("Google Cloud project Owner", "Grant the service account Owner on the selected project, including permission to manage access. Turn off for Compute Admin."),
      { key: "projectId", label: "Google Cloud project ID", type: "text", required: true, placeholder: "my-cloud-project" },
      { key: "serviceAccountKey", label: "Service account JSON key", type: "secret", required: true,
        help: "Paste the downloaded JSON key for a service account with the selected permissions on this project. Enable the Compute Engine API in the project." },
    ],
  },
  {
    id: CLOUD_ACCOUNTS.azure.credential, label: CLOUD_ACCOUNTS.azure.label, integration: { id: "azure", section: "cloud" }, capability: "server", icon: "azure", selector: null,
    optionalCapabilities: [CLOUD_ACCOUNT_DNS_GRANT],
    summary: "Provision virtual machines in an existing Azure resource group.",
    fields: [
      administratorAccess("Azure subscription Owner", "Grant the application Owner on the selected subscription, including permission to manage access. Turn off for Contributor on the selected resource group."),
      managedDnsField("Azure DNS"), { ...providerBillingField, fullAccessValue: "subscription", help: "Choose the scope that this workspace may import. Subscription reports include charges outside the deployment resource group and subscription invoices.",
        options: [{ value: "off", label: "Off" }, { value: "on", label: "Resource group spend" }, { value: "subscription", label: "Subscription spend and invoices" }] },
      { key: "tenantId", label: "Directory (tenant) ID", type: "text", required: true },
      { key: "subscriptionId", label: "Subscription ID", type: "text", required: true },
      { key: "resourceGroup", label: "Resource group", type: "text", required: true },
      { key: "clientId", label: "Application (client) ID", type: "text", required: true },
      { key: "clientSecret", label: "Client secret", type: "secret", required: true },
    ],
  },
  { id: CLOUD_ACCOUNTS.oblien.credential, label: CLOUD_ACCOUNTS.oblien.label, integration: { id: "oblien", section: "cloud" }, capability: "server", icon: "server", selector: null, fields: [],
    summary: "Connect a VM owned and billed by your Oblien account." },
  {
    id: "gitlab",
    label: "GitLab",
    capability: "git",
    icon: "gitlab",
    summary: "Deploy repositories from GitLab, including projects in subgroups.",
    selector: {
      label: "GitLab URL",
      placeholder: "https://gitlab.com",
      help: "Leave blank for GitLab.com.",
      required: false,
    },
    fields: [
      {
        key: "apiToken",
        label: "Access token",
        type: "secret",
        required: true,
        placeholder: "glpat-…",
        help: "Use read_api and read_repository for browsing and cloning. Automatic deployments require api scope and permission to manage project webhooks.",
      },
    ],
  },
  {
    id: "gitea",
    label: "Gitea",
    capability: "git",
    icon: "gitea",
    summary: "Deploy repositories from a Gitea instance.",
    selector: { label: "Gitea URL", placeholder: "https://git.example.com", required: true },
    fields: [
      {
        key: "apiToken",
        label: "Access token",
        type: "secret",
        required: true,
        help: "Use read:user and read:repository. Managing push webhooks requires write:repository and repository administrator access.",
      },
    ],
  },
  {
    id: "railway",
    label: "Railway",
    capability: "migration",
    icon: "railway",
    summary: "Import projects, services and persistent data from Railway.",
    selector: null,
    fields: [
      {
        key: "apiToken",
        label: "API token",
        type: "secret",
        inputType: "text",
        required: true,
        help: "Use a workspace token, or a project token for one environment.",
      },
      {
        key: "tokenType",
        label: "Token scope",
        type: "select",
        required: true,
        options: [
          { value: "workspace", label: "Workspace" },
          { value: "account", label: "Account" },
          { value: "project", label: "Project environment" },
        ],
      },
      {
        key: "workspaceId",
        label: "Workspace ID",
        type: "text",
        help: "Required for a workspace token. Find it in Railway workspace settings.",
      },
    ],
  },
  {
    id: "vercel",
    label: "Vercel",
    capability: "migration",
    icon: "vercel",
    summary:
      "Import applications and configuration from Vercel, with a review of linked data services.",
    selector: null,
    fields: [
      {
        key: "apiToken",
        label: "Access token",
        type: "secret",
        inputType: "text",
        required: true,
        help: "Create a token with access to the projects you want to import.",
      },
      {
        key: "teamId",
        label: "Team ID",
        type: "text",
        help: "For team projects, use the team ID from Vercel team settings.",
      },
    ],
  },
  {
    id: "docker-registry",
    label: "Container registry",
    capability: "image-pull",
    icon: "docker",
    summary: "Pull private images from a registry during deploys.",
    selector: {
      label: "Registry host",
      placeholder: "ghcr.io",
      help: "The host as it appears in your image reference — ghcr.io, registry.example.com:5000, or docker.io for Docker Hub.",
      required: true,
    },
    fields: [
      {
        key: "username",
        label: "Username",
        type: "text",
        required: true,
        placeholder: "your-user",
      },
      {
        key: "secret",
        label: "Password or access token",
        type: "secret",
        required: true,
        help: "Prefer a token scoped to read-only registry access over an account password.",
      },
    ],
  },
  {
    id: CLOUD_ACCOUNTS.cloudflare.credential,
    integration: cloudflareIntegration,
    label: "Cloudflare",
    capability: "dns",
    optionalCapabilities: [{ capability: "server", field: "manageWorkers", value: "on" }],
    icon: "cloudflare",
    summary: "Use your Cloudflare account for DNS, Workers and R2 backups.",
    // Org-wide: the token addresses every zone it can see, so there is nothing to scope
    // it to. See CredentialSelector.
    selector: null,
    fields: [
      {
        key: "apiToken",
        label: "API token",
        type: "secret",
        required: true,
        placeholder: "cfat_…",
        help: "Choose the services this token can access in Cloudflare.",
      },
      { ...managedDnsField("Cloudflare"), label: "Manage DNS records" },
      { key: "manageWorkers", label: "Deploy Workers", type: "select", permission: true,
        options: [{ value: "off", label: "Off" }, { value: "on", label: "On" }] },
      { key: "verifyR2", label: "Verify R2 storage", type: "select", permission: true,
        help: "Check that this token can list R2 buckets in your account.",
        options: [{ value: "off", label: "Off" }, { value: "on", label: "On" }] },
      { key: "accountId", label: "Cloudflare account ID", type: "text",
        help: "Copy the 32-character account ID from your Cloudflare dashboard." },
      { ...providerBillingField, help: "Read account usage, billing history and invoice references." },
    ],
  },
  {
    id: "digitalocean",
    integration: { id: "digitalocean", section: "cloud" },
    label: "DigitalOcean",
    capability: "dns",
    icon: "digitalocean",
    summary: "Manage DigitalOcean DNS and read team usage and invoices.",
    // Org-wide, like Cloudflare: the token addresses every domain the account hosts.
    selector: null,
    fields: [
      {
        key: "apiToken",
        label: "API token",
        type: "secret",
        inputType: "text",
        required: true,
        placeholder: "dop_v1_…",
        help: "A custom-scoped token with domain read, create, update and delete. Create it under API → Tokens.",
      },
      { ...managedDnsField("DigitalOcean"), label: "Manage DNS records" },
      { ...providerBillingField, fullAccessValue: "off", help: "For usage and invoices, grant account:read and billing:read on the team token." },
    ],
  },
] as const satisfies readonly CredentialProvider[];

export type CredentialProviderId = (typeof CREDENTIAL_PROVIDERS)[number]["id"];

/** The provider, or undefined for an id this build does not know. */
export function getCredentialProvider(id: string): CredentialProvider | undefined {
  return CREDENTIAL_PROVIDERS.find((p) => p.id === id);
}

/** Providers that can serve a capability — how a consumer asks, never by id. */
export function credentialProvidersFor(
  capability: CredentialCapability,
): readonly CredentialProvider[] {
  return CREDENTIAL_PROVIDERS.filter((p) => capability === "backup"
    ? credentialSupportsCapability(p, capability)
    : p.capability === capability);
}

/**
 * What the API returns in place of a secret.
 *
 * A CONSTANT, never a prefix or a length hint of the real value: a mask that varies with
 * the secret leaks part of it, and a UI that shows `sk-live-…` has published the useful
 * half of the key.
 */
export const CREDENTIAL_MASK = "••••••••";

/**
 * Split submitted values into what is stored readable and what is encrypted.
 *
 * ONE place decides that split, from the field declarations, so the storage layer never
 * has to know a provider's field names. Unknown keys are dropped rather than passed
 * through — otherwise a client could park arbitrary data (or a second copy of a secret)
 * in the readable column.
 */
export function splitCredentialValues(
  provider: CredentialProvider,
  values: Record<string, string | undefined>,
): { publicFields: Record<string, string>; secrets: Record<string, string> } {
  const publicFields: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const field of provider.fields) {
    const raw = values[field.key];
    if (raw == null || raw === "") continue;
    if (field.type === "secret") secrets[field.key] = provider.id === "cloudflare" && field.key === "apiToken" ? raw.trim() : raw;
    else publicFields[field.key] = raw.trim();
  }
  return { publicFields, secrets };
}

/**
 * Field-level validation, run on the server and reusable by the form.
 *
 * On UPDATE a secret may legitimately be absent — "leave blank to keep" — so
 * `existingSecretKeys` names the secrets already stored, and a required secret is only
 * missing when it is neither submitted nor already held.
 */
export function validateCredentialValues(
  provider: CredentialProvider,
  values: Record<string, string | undefined>,
  opts?: { existingSecretKeys?: readonly string[] },
): string[] {
  const held = new Set(opts?.existingSecretKeys ?? []);
  const errors: string[] = [];
  if (provider.id === "cloudflare" && (cloudflareWorkersEnabled(values) || values.verifyR2 === "on" || values.readBilling === "on") &&
      !/^[a-f0-9]{32}$/.test(values.accountId?.trim() ?? "")) {
    errors.push("Enter the 32-character Cloudflare account ID");
  }
  for (const field of provider.fields) {
    if (!field.required) continue;
    const submitted = values[field.key];
    if (submitted != null && submitted !== "") continue;
    if (field.type === "secret" && held.has(field.key)) continue; // kept as-is
    errors.push(`${field.label} is required`);
  }
  for (const field of provider.fields) {
    if (field.type !== "select") continue;
    const submitted = values[field.key];
    if (!submitted) continue;
    if (!field.options?.some((o) => o.value === submitted)) {
      errors.push(`${field.label} is not a valid choice`);
    }
  }
  return errors;
}

/**
 * The stored form of a selector, or null when the provider has none.
 *
 * Normalizing HERE is what makes a credential findable: `docker-registry` selectors go
 * through {@link normalizeRegistryHost}, the same function a pull uses to derive the
 * registry from an image reference, so `https://GHCR.IO/` typed in the form matches
 * `ghcr.io/org/img` at deploy time. A provider without a selector always stores null —
 * never `""`, which would make the unique index treat two org-wide tokens as distinct.
 */
export function normalizeCredentialSelector(
  provider: CredentialProvider,
  raw: string | null | undefined,
): string | null {
  if (!provider.selector) return null;
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (provider.capability === "git") {
    // A required host can accept a bare DNS name without interpreting a
    // scheme or port. A custom port always requires an explicit HTTPS URL.
    const host = provider.selector.required && /^[a-z0-9.-]+$/i.test(trimmed)
      ? "https://" + trimmed
      : trimmed;
    const origin = normalizeGitInstanceUrl(host);
    // An invalid optional origin must never fall back to the public host.
    if (!origin) return provider.selector.required ? null : trimmed;
    return !provider.selector.required && origin === gitProviderDefinition(provider.id)?.webBaseUrl
      ? null
      : origin;
  }
  return provider.id === "docker-registry" ? normalizeRegistryHost(trimmed) : trimmed.toLowerCase();
}
