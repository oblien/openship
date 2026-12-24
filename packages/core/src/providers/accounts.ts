import { AWS_ACCOUNT } from "./aws/account";
import { GCP_ACCOUNT } from "./gcp/account";
import { AZURE_ACCOUNT } from "./azure/account";
import { CLOUDFLARE_ACCOUNT } from "./cloudflare/account";
import { OBLIEN_ACCOUNT } from "./oblien/account";

export interface ProviderRegion {
  id: string;
  label: string;
}

export const HOSTING_KINDS = ["static", "node"] as const;
export type HostingKind = (typeof HOSTING_KINDS)[number];

/** Workspace connections keep their stored credential IDs when used by different features. */
export const CLOUD_ACCOUNTS = {
  aws: AWS_ACCOUNT,
  gcp: GCP_ACCOUNT,
  azure: AZURE_ACCOUNT,
  cloudflare: CLOUDFLARE_ACCOUNT,
  oblien: OBLIEN_ACCOUNT,
} as const;

export type CloudAccountProvider = keyof typeof CLOUD_ACCOUNTS;
export type HostedTarget = {
  [P in CloudAccountProvider]: (typeof CLOUD_ACCOUNTS)[P] extends { hosting: object } ? P : never;
}[CloudAccountProvider];

export function isHostedTarget(target: unknown): target is HostedTarget {
  return (
    typeof target === "string" &&
    Object.hasOwn(CLOUD_ACCOUNTS, target) &&
    "hosting" in CLOUD_ACCOUNTS[target as CloudAccountProvider]
  );
}

export function cloudAccountHosting(
  provider: CloudAccountProvider,
): Readonly<Partial<Record<HostingKind | "compose", string>>> {
  const account = CLOUD_ACCOUNTS[provider];
  return "hosting" in account ? account.hosting : {};
}
export const CLOUD_ACCOUNT_PROVIDER_IDS: readonly CloudAccountProvider[] = Object.keys(
  CLOUD_ACCOUNTS,
) as CloudAccountProvider[];

export type CloudBackupProvider = {
  [P in CloudAccountProvider]: (typeof CLOUD_ACCOUNTS)[P] extends { backup: string } ? P : never;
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
  const provider = CLOUD_BACKUP_PROVIDERS.find((key) => CLOUD_ACCOUNTS[key].credential === id);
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
  if (provider === "cloudflare" && fields && !/^[a-f0-9]{32}$/i.test(fields.accountId ?? ""))
    return;
  return provider;
}

/** The same grant governs the account control in Billing and the provider reader. */
export function cloudAccountBillingAccess(
  provider: BillingProvider,
  fields: Readonly<Record<string, string>>,
): "portal" | "off" | "account" | "resource-group" | "subscription" {
  if (
    provider === "oblien" ||
    provider === "gcp" ||
    ((provider === "cloudflare" || provider === "digitalocean") && fields.authorization === "oauth")
  )
    return "portal";
  if (provider === "cloudflare" && !/^[a-f0-9]{32}$/i.test(fields.accountId ?? "")) return "off";
  if (provider === "azure" && fields.readBilling === "subscription") return "subscription";
  if (fields.readBilling !== "on") return "off";
  return provider === "azure" ? "resource-group" : "account";
}

export const CLOUD_ACCOUNT_DNS_GRANT = {
  capability: "dns",
  field: "manageDns",
  value: "on",
} as const;

/** Existing DigitalOcean connections were DNS-only. */
export function digitalOceanDnsEnabled(
  fields: Readonly<Record<string, string | undefined>>,
): boolean {
  return fields.manageDns !== "off";
}

export function cloudAccountDnsEnabled(fields: Readonly<Record<string, string>>): boolean {
  return fields[CLOUD_ACCOUNT_DNS_GRANT.field] === CLOUD_ACCOUNT_DNS_GRANT.value;
}

export function cloudAccountProviderForCredential(id: string): CloudAccountProvider | undefined {
  return CLOUD_ACCOUNT_PROVIDER_IDS.find((provider) => CLOUD_ACCOUNTS[provider].credential === id);
}

export interface ProviderCharge {
  amount: string;
  currency: string;
}

// Providers return fractional cents and credits. Only round for display.
export function addBillingDecimals(a: string, b: string): string {
  const parse = (value: string) => {
    const parts =
      value.length <= 128 && /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i.exec(value);
    if (!parts || !Number.isFinite(Number(value)) || Math.abs(Number(parts[4] ?? 0)) > 64)
      throw new RangeError("Invalid billing quantity.");
    return {
      value: BigInt(parts[1] + parts[2] + (parts[3] ?? "")),
      scale: (parts[3]?.length ?? 0) - Number(parts[4] ?? 0),
    };
  };
  const left = parse(a),
    right = parse(b);
  const scale = Math.max(0, left.scale, right.scale);
  const sum =
    left.value * 10n ** BigInt(scale - left.scale) +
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

export const BILLING_ACCESS_STATUSES = [
  "available",
  "portal",
  "permission",
  "unavailable",
] as const;
export type BillingAccessStatus = (typeof BILLING_ACCESS_STATUSES)[number];
export const REPORTING_PROVIDERS = ["aws", "azure", "cloudflare", "digitalocean"] as const;
export type ReportingProvider = (typeof REPORTING_PROVIDERS)[number];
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
      if (fields.resourceGroup)
        return scope + "/resourcegroups/" + fields.resourceGroup.toLowerCase();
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
