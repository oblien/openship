import {
  AppError,
  cloudBackupProviderForCredential,
  cloudAccountBillingAccess,
  computeProviderForCredential,
  cloudAccountRegion,
  type CloudflareReleaseDestination,
  type ComputeProvider,
} from "@repo/core";
import { repos } from "@repo/db";
import { getConnectionAccess } from "./connection-authorization";
import { decodeCredentialSecrets } from "./credential.service";
import { awsAccount } from "./aws/account";
import { gcpAccount } from "./gcp/account";
import { azureAccount } from "./azure/account";
import { cloudflareAccount } from "./cloudflare/account";
export { cloudCredentialSetup } from "./aws/account";

export interface AccountOptions {
  org: string;
  linkedWorker?: CloudflareReleaseDestination["linkedWorker"];
  fields: Record<string, string>;
  secrets: Record<string, string>;
  region: string;
  administratorAccess?: boolean;
  billingAccess: ReturnType<typeof cloudAccountBillingAccess>;
}

export function cloudAccount(
  provider: ComputeProvider,
  org: string,
  fields: Record<string, string>,
  secrets: Record<string, string>,
  region: string = cloudAccountRegion(provider, fields),
  linkedWorker?: CloudflareReleaseDestination["linkedWorker"],
) {
  const billingAccess = cloudAccountBillingAccess(provider, fields);
  const administratorAccess = fields.administratorAccess
    ? fields.administratorAccess === "on"
    : undefined;
  const options = { org, fields, secrets, region, billingAccess, administratorAccess };
  switch (provider) {
    case "aws":
      return { provider, ...awsAccount(options) };
    case "gcp":
      return { provider, ...gcpAccount(options) };
    case "azure":
      return { provider, ...azureAccount(options) };
    case "cloudflare":
      return { provider, ...cloudflareAccount({ ...options, linkedWorker }) };
  }
}

export async function resolveCloudAccount(
  org: string,
  credentialId: string | null,
  region?: string,
  capability: "compute" | "backups" = "compute",
  linkedWorker?: CloudflareReleaseDestination["linkedWorker"],
) {
  const record = credentialId && (await repos.credential.findById(org, credentialId));
  const providerFor =
    capability === "backups" ? cloudBackupProviderForCredential : computeProviderForCredential;
  const provider = record && providerFor(record.provider, record.publicFields);
  const errorCode =
    capability === "backups" ? "BACKUP_CONNECTION_REQUIRED" : "COMPUTE_CONNECTION_REQUIRED";
  if (!record || record.status !== "active" || !provider)
    throw new AppError(
      capability === "backups"
        ? "Select an active backup connection in this organization."
        : "Select an active compute connection in this organization.",
      409,
      errorCode,
    );
  const secrets =
    provider === "cloudflare" && record.publicFields.authorization === "oauth"
      ? (await getConnectionAccess(org, record.id, (id): id is "cloudflare" => id === "cloudflare"))
          .secrets
      : decodeCredentialSecrets(record);
  if (!secrets)
    throw new AppError(
      "The cloud credential cannot be decrypted on this controller.",
      409,
      errorCode,
    );
  return {
    provider,
    record,
    capabilities: cloudAccount(provider, org, record.publicFields, secrets, region, linkedWorker),
  };
}
