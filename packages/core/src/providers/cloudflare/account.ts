import type { HostingKind } from "../accounts";

export const cloudflareImportKinds = {
  worker: "Workers & Static Assets",
  pages: "Pages",
} as const;

export const cloudflareProjectKinds = {
  worker: "function",
  pages: "site",
} as const satisfies Record<keyof typeof cloudflareImportKinds, string>;

export const CLOUDFLARE_ACCOUNT = {
  shortName: "Cloudflare",
  label: "Cloudflare",
  credential: "cloudflare",
  backup: "Cloudflare R2",
  hosting: { static: "Workers Static Assets", node: "Cloudflare Workers" } satisfies Record<
    HostingKind,
    string
  >,
} as const;

export const CLOUDFLARE_COMPUTE = {
  ...CLOUDFLARE_ACCOUNT,
  label: "Cloudflare Workers",
  kind: "worker",
  enabled: cloudflareWorkersEnabled,
  region: "global",
  size: "worker",
} as const;

export const WORKER_BUNDLE_LIMITS = { bytes: 3_000_000, files: 512 } as const;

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

/** Existing token connections served DNS. Browser grants carry their own consent. */
export function cloudflareDnsEnabled(
  fields: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    fields.manageDns !== "off" &&
    fields.dnsAccess !== "discovery" &&
    (fields.authorization !== "oauth" || fields.dnsAccess === "manage")
  );
}

export function cloudflareWorkersEnabled(
  fields: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    fields.manageWorkers === "on" &&
    (fields.authorization !== "oauth" ||
      (fields.workerAccess === "deploy" && /^[a-f0-9]{32}$/.test(fields.accountId ?? "")))
  );
}

type ConnectionFields = Readonly<Record<string, string | undefined>>;

export function pendingCloudflareAccount(fields: ConnectionFields): boolean {
  return (
    fields.authorization === "oauth" &&
    !fields.accountId &&
    (fields.workerAccess === "read" || fields.workerAccess === "deploy")
  );
}

export function cloudflareInventoryEnabled(fields: ConnectionFields): boolean {
  return (
    cloudflareWorkersEnabled(fields) ||
    (fields.authorization === "oauth" &&
      fields.workerAccess === "read" &&
      /^[a-f0-9]{32}$/.test(fields.accountId ?? ""))
  );
}

export function cloudflareCanListZones(
  fields: Readonly<Record<string, string | undefined>>,
): boolean {
  if (fields.authorization === "oauth" && fields.workerAccess) return false;
  // Older DNS tokens can discover zones without an explicit discovery grant.
  // Turning off a billing-only connection must not enable DNS discovery.
  return (
    cloudflareDnsEnabled(fields) ||
    (!cloudflareWorkersEnabled(fields) &&
      (fields.dnsAccess === "discovery" || (fields.verifyR2 !== "on" && !fields.readBilling)))
  );
}
