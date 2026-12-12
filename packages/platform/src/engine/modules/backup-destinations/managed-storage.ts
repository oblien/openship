import { createHash, randomUUID } from "node:crypto";
import type { BackupDestinationRow } from "@repo/adapters";
import type { CreateBackupDestinationInput, ManagedBackupBinding } from "@repo/contracts";
import { AppError, ConflictError, ValidationError } from "@repo/core";
import { repos, type BackupDestination } from "@repo/db";
import type { ExecutionContext } from "../../../context";
import { env } from "../../config/env";
import { authorization } from "../../lib/authorization";
import { runConnectivityCheck } from "../../lib/connectivity";
import "../../lib/connectivity-checks";
import { requireOrganizationAdmin } from "../../lib/organization-authorization";
import { createProvisionLock } from "../../lib/provision-lock";
import { cloudAccount, resolveCloudAccount } from "../credentials/cloud-account";

type Replacement = { fields: Record<string, string>; secrets: Record<string, string> };

function bucketName(identity: string[]) {
  return (
    "openship-backup-" +
    createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32)
  );
}

async function storageFor(
  organizationId: string,
  binding: ManagedBackupBinding,
  requestedRegion?: string | null,
  saved?: { row: BackupDestination; replacement?: Replacement },
) {
  const { provider, credentialId } = binding;
  const replacement = saved?.replacement;
  const account = replacement
    ? cloudAccount(
        provider,
        organizationId,
        replacement.fields,
        replacement.secrets,
        requestedRegion ?? undefined,
      )
    : (
        await resolveCloudAccount(
          organizationId,
          credentialId,
          requestedRegion ?? undefined,
          "backups",
        )
      ).capabilities;
  if (account.provider !== provider || !account.backups)
    throw new ValidationError("Choose a connection for this storage provider.");

  const storage = account.backups();
  const { region, endpoint } = storage;
  if (requestedRegion != null && requestedRegion !== region)
    throw new ValidationError("Choose an available backup region.");

  // Organization imports remap the organization ID but preserve the globally
  // unique connection ID. Still require the organization-scoped lookup above
  // and adapter ownership check. Accept the previous name only on saved rows.
  const identity = [provider, credentialId, region];
  const bucket =
    saved && saved.row.bucket === bucketName([organizationId, ...identity])
      ? saved.row.bucket
      : bucketName(identity);
  if (
    saved &&
    (saved.row.bucket !== bucket ||
      saved.row.endpoint !== endpoint ||
      saved.row.pathPrefix !== null)
  )
    throw new ConflictError("The saved backup destination no longer matches its cloud connection.");
  const target = {
    kind: "s3_compatible" as const,
    organizationId,
    bucket,
    endpoint,
    region,
    pathPrefix: null,
    managedProvider: provider,
    managedCredentialId: credentialId,
  };
  return {
    target,
    provision: () => storage.provision(bucket),
    adapterRow(id: string, name: string): BackupDestinationRow {
      return {
        id,
        name,
        kind: target.kind,
        organizationId,
        bucket,
        endpoint,
        region,
        pathPrefix: null,
        publicNetworkOnly: env.CLOUD_MODE,
        s3Credentials: () => storage.credentials(bucket),
        accessKeyIdEnc: null,
        secretAccessKeyEnc: null,
        sshHost: null,
        sshPort: null,
        sshUser: null,
        sftpPasswordEnc: null,
        sftpPrivateKeyEnc: null,
        sftpKeyPassphraseEnc: null,
      };
    },
  };
}

export async function createManagedDestination(
  ctx: ExecutionContext,
  input: CreateBackupDestinationInput,
  binding: ManagedBackupBinding,
) {
  await authorization.authorize(
    { ...ctx, scopeMode: "fixed" },
    {
      resourceType: "settings",
      resourceId: "*",
      action: "admin",
    },
  );
  await requireOrganizationAdmin(ctx);
  const { organizationId } = ctx;
  const name = input.name.trim();
  return createProvisionLock(`connection:token:${organizationId}:${binding.credentialId}`).run(
    async () => {
      const storage = await storageFor(organizationId, binding, input.region);
      const links = await repos.backupDestination.managedBindings(
        organizationId,
        binding.credentialId,
      );
      if (links.some((link) => link.region === storage.target.region))
        throw new ConflictError("This connection already has a backup destination in that region.");
      if (await repos.backupDestination.findByNameInOrganization(organizationId, name))
        throw new ConflictError("A backup destination with this name already exists.");

      const id = `bkd_${randomUUID()}`;
      await storage.provision();
      const result = await runConnectivityCheck("backup-destination", storage.adapterRow(id, name));
      if (!result.ok)
        throw new AppError(
          result.message || "Could not verify backup storage.",
          422,
          "BACKUP_STORAGE_PROBE",
        );
      return repos.backupDestination.create({
        ...storage.target,
        id,
        name,
        isDefault: input.isDefault ?? false,
        lastVerifiedAt: new Date(),
      });
    },
  );
}

/** Re-resolve the workspace connection on every run, restore and retention pass.
 * An imported or damaged row can neither create storage nor redirect credentials. */
export async function managedAdapterRow(row: BackupDestination): Promise<BackupDestinationRow> {
  return savedAdapterRow(row);
}

async function savedAdapterRow(
  row: BackupDestination,
  replacement?: Replacement,
): Promise<BackupDestinationRow> {
  const { managedProvider: provider, managedCredentialId: credentialId } = row;
  if (!provider || !credentialId || row.kind !== "s3_compatible" || !row.region)
    throw new ValidationError("The managed backup connection is incomplete.");
  const storage = await storageFor(row.organizationId, { provider, credentialId }, row.region, {
    row,
    replacement,
  });
  return storage.adapterRow(row.id, row.name);
}

/** Called under the connection lock, after verifying the provider and account
 * identity. Probe existing buckets with the candidate secrets before saving. */
export async function verifyBackupRotation(
  organizationId: string,
  binding: ManagedBackupBinding,
  replacement: Replacement,
) {
  const destinations = await repos.backupDestination.listByOrganization(organizationId);
  for (const row of destinations) {
    if (row.managedCredentialId !== binding.credentialId) continue;
    if (row.managedProvider !== binding.provider)
      throw new ConflictError(
        "The saved backup destination no longer matches its cloud connection.",
      );
    const adapter = await savedAdapterRow(row, replacement);
    const result = await runConnectivityCheck("backup-destination", adapter);
    if (!result.ok)
      throw new ValidationError(
        `Could not verify access to backup destination “${row.name}”. The connection was not changed. ${result.message ?? ""}`.trim(),
      );
  }
}
