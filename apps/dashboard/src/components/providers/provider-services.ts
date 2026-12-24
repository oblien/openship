import {
  HOSTING_KINDS,
  CLOUD_ACCOUNTS,
  cloudBackupConnectionCandidate,
  cloudBackupProviderForCredential,
  cloudAccountHosting,
  type CloudAccountProvider,
  type HostingKind,
  CLOUD_ACCOUNT_DNS_GRANT,
  cloudAccountProviderForCredential,
  computeProviderForCredential,
  credentialSupportsCapability,
  providesVirtualMachines,
  isVmProvider,
  usesVmAuthorization,
  type ComputeProvider,
  type CredentialProvider,
} from "@repo/core";
import { accountResourceHref } from "@/lib/integration-navigation";
import type { Dictionary } from "@/i18n";
import type { Credential } from "@/lib/api/credentials";
import type { IconName } from "@repo/ui/icons";

export function computeServiceIcon(provider: ComputeProvider) {
  return providesVirtualMachines(provider) ? "server" : "cloud";
}

export function hostingService(provider: CloudAccountProvider, kind: HostingKind | "compose") {
  const label = cloudAccountHosting(provider)[kind];
  return label
    ? { label, icon: kind === "static" ? ("globe" as const) : kind === "compose" ? ("layers" as const) : ("code" as const) }
    : undefined;
}

const grantIcons: Readonly<Record<string, IconName>> = {
  administratorAccess: "shield",
  manageWorkers: "cloud",
  verifyR2: "database",
  [CLOUD_ACCOUNT_DNS_GRANT.field]: "globe",
  readBilling: "receipt",
};

export function permissionFieldIcon(key: string): IconName {
  return grantIcons[key] ?? "key";
}

/** Project the controller's credential catalog, optionally scoped to a saved account. */
export function providerServices(descriptor: CredentialProvider, account?: Credential) {
  const compute = computeProviderForCredential(descriptor.id, account && (account.publicFields ?? {}));
  const connection = cloudAccountProviderForCredential(descriptor.id);
  const attachedServers = isVmProvider(connection) ? connection : undefined;
  const dns = credentialSupportsCapability(
    descriptor,
    "dns",
    account ? (account.publicFields ?? {}) : undefined,
  );
  // Hosting follows the saved compute grant. A DNS-only account has no Worker inventory.
  const hosting: ProviderServiceItem[] = compute
    ? HOSTING_KINDS.flatMap((kind) => hostingService(compute, kind) ?? [])
    : [];
  if (compute === "aws" && (!account || account.publicFields?.administratorAccess === "on"))
    hosting.push({ label: CLOUD_ACCOUNTS.aws.hosting.compose, icon: "layers" });
  const backup = cloudBackupProviderForCredential(descriptor.id, account && (account.publicFields ?? {}));
  return { connection, compute, attachedServers, dns, hosting, backup };
}

export interface ProviderServiceItem {
  label: string;
  icon: IconName;
  action?: { label: string; href: string };
}

export function providerServiceItems(
  services: ReturnType<typeof providerServices>,
  t: Dictionary,
  account?: Credential,
  attachedVmServerId?: string,
) {
  const items: ProviderServiceItem[] = [];
  const host = services.compute ?? services.attachedServers;
  // A non-VM compute entry can group the same hosting services listed below.
  // Keep its management action on the account page, but count only the services in the directory.
  if (host && (account || services.attachedServers || !services.hosting.length)) {
    const label = services.compute
      ? t.servers.compute.services[services.compute]
      : t.dashboard.nav.servers;
    let action: ProviderServiceItem["action"];
    if (account?.status === "active") {
      if (usesVmAuthorization(host) && attachedVmServerId) {
        action = {
          label: t.servers.compute.open,
          href: "/servers/" + encodeURIComponent(attachedVmServerId),
        };
      } else {
        action = {
          label: usesVmAuthorization(host)
            ? t.servers.providerPicker.connect
            : isVmProvider(host)
              ? t.servers.setup.addServer
              : t.servers.accountInventory.workers,
          href: accountResourceHref(host, account.id),
        };
      }
    }
    items.push({
      label,
      icon: services.compute ? computeServiceIcon(services.compute) : "server",
      action,
    });
  }
  if (services.dns) items.push({ label: t.settings.common.toast.dns, icon: "globe" });
  items.push(...services.hosting);
  const backup = services.backup ?? (account && cloudBackupConnectionCandidate(account.provider, account.publicFields));
  if (backup) {
    items.push({
      label: CLOUD_ACCOUNTS[backup].backup + " · " + t.dashboard.nav.backups,
      icon: "database",
      action: account?.status === "active" ? {
        label: services.backup ? t.misc.backups.addDestination : t.settings.credentials.connect,
        href: "/backups?" + new URLSearchParams({ provider: backup, credentialId: account.id }),
      } : undefined,
    });
  }
  return items;
}
