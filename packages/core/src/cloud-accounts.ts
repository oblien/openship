export const HOSTING_KINDS = ["static", "node"] as const;
export type HostingKind = (typeof HOSTING_KINDS)[number];

/** Workspace connections keep their stored credential IDs when used by different features. */
export const CLOUD_ACCOUNTS = {
  aws: {
    shortName: "AWS", label: "Amazon Web Services", credential: "aws-compute",
    backup: "Amazon S3",
    hosting: { static: "S3 + CloudFront", node: "AWS Lambda", compose: "ECS Fargate" } satisfies Record<HostingKind | "compose", string>,
  },
  gcp: { shortName: "Google Cloud", label: "Google Cloud", credential: "gcp-compute" },
  azure: { shortName: "Azure", label: "Microsoft Azure", credential: "azure-compute" },
  cloudflare: {
    shortName: "Cloudflare", label: "Cloudflare", credential: "cloudflare",
    backup: "Cloudflare R2",
    hosting: { static: "Workers Static Assets", node: "Cloudflare Workers" } satisfies Record<HostingKind, string>,
  },
  oblien: { label: "Oblien", credential: "oblien" },
} as const;

export type CloudAccountProvider = keyof typeof CLOUD_ACCOUNTS;

export function cloudAccountHosting(provider: CloudAccountProvider): Readonly<Partial<Record<HostingKind | "compose", string>>> {
  const account = CLOUD_ACCOUNTS[provider];
  return "hosting" in account ? account.hosting : {};
}
export const AWS_ADMINISTRATOR_POLICY_ARN = "arn:aws:iam::aws:policy/AdministratorAccess";
export const CLOUD_ACCOUNT_PROVIDER_IDS: readonly CloudAccountProvider[] =
  Object.keys(CLOUD_ACCOUNTS) as CloudAccountProvider[];

export type CloudBackupProvider = {
  [P in CloudAccountProvider]: typeof CLOUD_ACCOUNTS[P] extends { backup: string } ? P : never
}[CloudAccountProvider];
export const CLOUD_BACKUP_PROVIDERS = CLOUD_ACCOUNT_PROVIDER_IDS.filter(
  (provider): provider is CloudBackupProvider => "backup" in CLOUD_ACCOUNTS[provider],
);

/** DNS tokens can be reused once the owner supplies the account ID.
 * A DNS OAuth grant cannot be upgraded into a storage credential. */
export function cloudBackupConnectionCandidate(
  id: string,
  fields?: Readonly<Record<string, string>>,
): CloudBackupProvider | undefined {
  const provider = CLOUD_BACKUP_PROVIDERS.find(key => CLOUD_ACCOUNTS[key].credential === id);
  if (provider === "cloudflare" && fields?.authorization === "oauth") return;
  return provider;
}

/** Without fields, return catalog support. With a connection, check its identity.
 * Storage permissions are tested by the adapter before saving a destination. */
export function cloudBackupProviderForCredential(
  id: string,
  fields?: Readonly<Record<string, string>>,
): CloudBackupProvider | undefined {
  const provider = cloudBackupConnectionCandidate(id, fields);
  if (provider === "cloudflare" && fields && !/^[a-f0-9]{32}$/i.test(fields.accountId ?? "")) return;
  return provider;
}

/** The same grant governs the account control in Billing and the provider reader. */
export function cloudAccountBillingAccess(
  provider: BillingProvider,
  fields: Readonly<Record<string, string>>,
): "portal" | "off" | "account" | "resource-group" | "subscription" {
  if (provider === "oblien" || provider === "gcp" ||
      ((provider === "cloudflare" || provider === "digitalocean") && fields.authorization === "oauth")) return "portal";
  if (provider === "cloudflare" && !/^[a-f0-9]{32}$/i.test(fields.accountId ?? "")) return "off";
  if (provider === "azure" && fields.readBilling === "subscription") return "subscription";
  if (fields.readBilling !== "on") return "off";
  return provider === "azure" ? "resource-group" : "account";
}

export const CLOUD_ACCOUNT_DNS_GRANT = { capability: "dns", field: "manageDns", value: "on" } as const;

export type ApiTokenOwner = "user" | "account";
export const CLOUDFLARE_TOKEN_SETTINGS = {
  user: "https://dash.cloudflare.com/profile/api-tokens",
  account: "https://dash.cloudflare.com/?to=/:account/api-tokens",
} as const satisfies Record<ApiTokenOwner, string>;

export function cloudflareAccountTokensUrl(accountId?: string): string {
  return accountId && /^[a-f0-9]{32}$/i.test(accountId)
    ? `https://dash.cloudflare.com/${accountId}/api-tokens`
    : CLOUDFLARE_TOKEN_SETTINGS.account;
}

/** Existing DigitalOcean connections were DNS-only. */
export function digitalOceanDnsEnabled(fields: Readonly<Record<string, string | undefined>>): boolean {
  return fields.manageDns !== "off";
}

export function cloudAccountDnsEnabled(fields: Readonly<Record<string, string>>): boolean {
  return fields[CLOUD_ACCOUNT_DNS_GRANT.field] === CLOUD_ACCOUNT_DNS_GRANT.value;
}

/** Existing token connections served DNS. Browser grants carry their own consent. */
export function cloudflareDnsEnabled(fields: Readonly<Record<string, string | undefined>>): boolean {
  return fields.manageDns !== "off" && fields.dnsAccess !== "discovery" &&
    (fields.authorization !== "oauth" || fields.dnsAccess === "manage");
}

export function cloudflareWorkersEnabled(fields: Readonly<Record<string, string | undefined>>): boolean {
  return fields.authorization !== "oauth" && fields.manageWorkers === "on";
}

export function cloudflareCanListZones(fields: Readonly<Record<string, string | undefined>>): boolean {
  // Older DNS tokens can discover zones without an explicit discovery grant.
  // Turning off a billing-only connection must not enable DNS discovery.
  return cloudflareDnsEnabled(fields) ||
    (!cloudflareWorkersEnabled(fields) &&
      (fields.dnsAccess === "discovery" || (fields.verifyR2 !== "on" && !fields.readBilling)));
}

export function cloudAccountProviderForCredential(id: string): CloudAccountProvider | undefined {
  return CLOUD_ACCOUNT_PROVIDER_IDS.find(
    (provider) => CLOUD_ACCOUNTS[provider].credential === id,
  );
}

export interface ProviderCharge {
  amount: string;
  currency: string;
}

// Providers return fractional cents and credits. Only round for display.
export function addBillingDecimals(a: string, b: string): string {
  const parse = (value: string) => {
    const parts = value.length <= 128 && /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i.exec(value);
    if (!parts || !Number.isFinite(Number(value)) || Math.abs(Number(parts[4] ?? 0)) > 64)
      throw new RangeError("Invalid billing quantity.");
    return {
      value: BigInt(parts[1] + parts[2] + (parts[3] ?? "")),
      scale: (parts[3]?.length ?? 0) - Number(parts[4] ?? 0),
    };
  };
  const left = parse(a), right = parse(b);
  const scale = Math.max(0, left.scale, right.scale);
  const sum = left.value * 10n ** BigInt(scale - left.scale) +
    right.value * 10n ** BigInt(scale - right.scale);
  if (!scale) return String(sum);
  const digits = (sum < 0n ? -sum : sum).toString().padStart(scale + 1, "0");
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return (sum < 0n ? "-" : "") + digits.slice(0, -scale) + (fraction ? "." + fraction : "");
}

export class BillingTotals {
  private rows = new Map<string, { name: string; unit: string; value: string }>();
  add(name: string, unit: string, quantity: string | number) {
    const key = JSON.stringify([name, unit]);
    const value = addBillingDecimals(this.rows.get(key)?.value ?? "0", String(quantity));
    this.rows.set(key, { name, unit, value });
  }

  values() {
    return Array.from(this.rows.values());
  }
}

export type BillingAccessStatus = "available" | "portal" | "permission" | "unavailable";
export type ReportingProvider = "aws" | "azure" | "cloudflare" | "digitalocean";
export type BillingProvider = CloudAccountProvider | ReportingProvider;

export function billingProviderForCredential(id: string): BillingProvider | undefined {
  return id === "digitalocean" ? id : cloudAccountProviderForCredential(id);
}

/** Only compare provider identities. A renamed connection or shared display name
 * must never attach a different payer's statement to the active account. */
export function billingScopeForConnection(
  provider: BillingProvider,
  fields: Readonly<Record<string, string>>,
): string | undefined {
  switch (provider) {
    case "aws":
      return fields.roleArn?.match(/^arn:[^:]+:iam::(\d{12}):role\//)?.[1];
    case "cloudflare":
      return fields.accountId?.toLowerCase();
    case "azure": {
      if (!fields.tenantId || !fields.subscriptionId) return;
      const scope = (fields.tenantId + "/subscriptions/" + fields.subscriptionId).toLowerCase();
      if (fields.readBilling === "subscription") return scope;
      if (fields.resourceGroup) return scope + "/resourcegroups/" + fields.resourceGroup.toLowerCase();
      return;
    }
    case "digitalocean":
      return fields.billingScope;
  }
}

export interface ProviderBillingData {
  services?: { name: string; amount: ProviderCharge }[];
  daily?: { date: string; amount: ProviderCharge }[];
  usage?: { name: string; value: string; unit: string }[];
  costAccess?: BillingAccessStatus;
  usageAccess?: BillingAccessStatus;
  credentialId?: string;
  previousCostsAt?: string;
  previousInvoicesAt?: string;
  previousUsageAt?: string;
  charges: ProviderCharge[];
  provisional: boolean;
  invoices: { id: string; issued?: string; total?: ProviderCharge }[];
  activity?: {
    id: string;
    date: string;
    kind: string;
    amount: ProviderCharge;
    invoiceId?: string;
  }[];
  invoiceAccess: BillingAccessStatus;
}

export const CLOUD_BILLING_PORTALS = {
  aws: "https://console.aws.amazon.com/billing/home#/bills",
  gcp: "https://console.cloud.google.com/billing",
  azure: "https://portal.azure.com/#view/Microsoft_Azure_Billing/BillingMenuBlade/~/Invoices",
  cloudflare: "https://dash.cloudflare.com/?to=/:account/billing",
  oblien: "https://oblien.com/dashboard/credits",
  digitalocean: "https://cloud.digitalocean.com/account/billing",
} as const;

export function providerBillingPortal(provider: BillingProvider, scope?: string) {
  return provider === "cloudflare" && scope && /^[a-f0-9]{32}$/.test(scope)
    ? "https://dash.cloudflare.com/" + scope + "/billing"
    : CLOUD_BILLING_PORTALS[provider];
}

export function providerBillingPeriod(month: string, now = new Date()) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return;
  const start = month + "-01";
  const first = new Date(start + "T00:00:00Z");
  const age =
    (now.getUTCFullYear() - first.getUTCFullYear()) * 12 + now.getUTCMonth() - first.getUTCMonth();
  if (age < 0 || age > 12) return;
  const end = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1));
  const tomorrow = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
  return {
    start,
    end: new Date(Math.min(+end, +tomorrow)).toISOString().slice(0, 10),
    current: age === 0,
  };
}

export const oblienVmConsoleUrl = (vmId: string) =>
  "https://oblien.com/dashboard/vms/" + encodeURIComponent(vmId);
