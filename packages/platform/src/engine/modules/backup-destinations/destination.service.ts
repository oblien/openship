/**
 * Backup destinations — per-user CRUD + preflight.
 *
 * Credentials are encrypted with the existing `enc1:` envelope from
 * lib/credential-encryption.ts. Serialized destinations NEVER contain
 * ciphertext or plaintext — only `hasCredentials` flags and metadata.
 *
 * Preflight calls the destination adapter's `preflight()` (writes +
 * reads + deletes a probe object). On success we stamp lastVerifiedAt;
 * on failure we record the error so the dashboard can surface it.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { repos, type BackupDestination } from "@repo/db";
import type {
  BackupDestination as PublicBackupDestination,
  BackupDestinationHistory,
  CreateBackupDestinationInput,
  ListBackupDestinationRunsInput,
  UpdateBackupDestinationInput,
} from "@repo/contracts";
import type { BackupDestinationRow } from "@repo/adapters";
import crypto from "node:crypto";
import { encryptSecretField } from "@repo/platform/engine/lib/credential-encryption";
import { assertResourceInOrg } from "@repo/platform/engine/lib/resource-access";
import type { ExecutionContext as RequestContext } from "../../../context";
import { env } from "@repo/platform/engine/config/env";
import { assertPublicUrl, assertPublicHost } from "@repo/platform/engine/lib/ssrf-guard";
import { toAdapterRow, hydrateServerAdapterRow } from "@repo/platform/engine/modules/backup-destinations/hydrate-server";
import { assertLocalDestinationAllowed } from "@repo/platform/engine/modules/backup-destinations/local-gate";
import { safeErrorMessage, type ConnectivityCode } from "@repo/core";
import { runConnectivityCheck } from "@repo/platform/engine/lib/connectivity";
import "@repo/platform/engine/lib/connectivity-checks"; // registers the backup-destination check

/**
 * Gate + sandbox a local destination endpoint at WRITE time, so the operator gets
 * the refusal while they're still editing rather than at the next backup run.
 *
 * The policy itself lives in ./local-gate.ts and is enforced again on every path
 * that USES a destination (`toAdapterRow`) — this call is the early, friendly copy
 * of that check, not the authority. Keeping one implementation is the point: the
 * two used to be able to disagree, and only this one existed.
 */
async function validateLocalEndpoint(endpoint: string): Promise<void> {
  await assertLocalDestinationAllowed(endpoint);
}

// ─── Public shapes ───────────────────────────────────────────────────────────

export type CreateDestinationInput = CreateBackupDestinationInput;
export type UpdateDestinationInput = UpdateBackupDestinationInput;
export type SerializedDestination = PublicBackupDestination;

export function serializeDestination(
  row: BackupDestination,
  stats?: Awaited<ReturnType<typeof repos.backupRun.statsByDestination>>[number],
): SerializedDestination {
  return {
    id: row.id,
    ...(row.managedProvider && row.managedCredentialId && {
      managed: { provider: row.managedProvider, credentialId: row.managedCredentialId },
    }),
    name: row.name,
    kind: row.kind,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    pathPrefix: row.pathPrefix,
    sshHost: row.sshHost,
    sshPort: row.sshPort,
    sshUser: row.sshUser,
    serverId: row.serverId,
    hasAccessKeyId: !!row.accessKeyIdEnc,
    hasSecretAccessKey: !!row.secretAccessKeyEnc,
    hasSftpPassword: !!row.sftpPasswordEnc,
    hasSftpPrivateKey: !!row.sftpPrivateKeyEnc,
    hasSftpKeyPassphrase: !!row.sftpKeyPassphraseEnc,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastVerifyError: row.lastVerifyError,
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    stats: stats ? {
      storedBytes: stats.storedBytes,
      runCount: stats.runCount,
      lastRunAt: stats.lastRunAt?.toISOString() ?? null,
      savedCount: stats.savedCount,
      activeCount: stats.activeCount,
      failedCount: stats.failedCount,
      cancelledCount: stats.cancelledCount,
    } : null,
  };
}

// ─── CRUD ────────────────────────────────────────────────────────────────────

export async function listDestinations(ctx: RequestContext): Promise<SerializedDestination[]> {
  const [rows, stats] = await Promise.all([
    repos.backupDestination.listByOrganization(ctx.organizationId),
    repos.backupRun.statsByDestination(ctx.organizationId),
  ]);
  const statsById = new Map(stats.filter((s) => s.destinationId).map((s) => [s.destinationId!, s]));
  return rows.map((row) => serializeDestination(row, statsById.get(row.id)));
}

export async function getDestination(
  ctx: RequestContext,
  id: string,
): Promise<SerializedDestination> {
  const row = await repos.backupDestination.findById(id);
  assertResourceInOrg(row, "Destination", ctx.organizationId, id);
  return serializeDestination(row);
}

/** One policy that targets a destination, resolved for the detail page's
 *  "used by" view. */
export interface DestinationUsagePolicy {
  policyId: string;
  sourceKind: string;
  projectId: string | null;
  projectName: string | null;
  projectSlug: string | null;
  serviceId: string | null;
  serviceName: string | null;
  mailServerId: string | null;
  payloadKind: string;
  cronExpression: string | null;
  enabled: boolean;
  lastRun:
    | { id: string; status: string; startedAt: string; finishedAt: string | null; bytesTransferred: number | null }
    | null;
}

export interface DestinationUsage {
  destination: SerializedDestination;
  policies: DestinationUsagePolicy[];
}

/**
 * A destination plus everything that backs up to it: its storage rollup and the
 * policies (project/service or mail-server) targeting it, each with its last
 * run. Powers the destination detail page — the "what owns this" view.
 */
export async function getDestinationUsage(ctx: RequestContext, id: string): Promise<DestinationUsage> {
  const row = await repos.backupDestination.findById(id);
  assertResourceInOrg(row, "Destination", ctx.organizationId, id);

  const [stats, policies] = await Promise.all([
    repos.backupRun.statsByDestination(ctx.organizationId),
    repos.backupPolicy.listByDestination(id),
  ]);
  const destination = serializeDestination(row, stats.find((s) => s.destinationId === id));

  const projectCache = new Map<string, Awaited<ReturnType<typeof repos.project.findById>>>();
  const serviceCache = new Map<string, Awaited<ReturnType<typeof repos.service.findById>>>();
  const out: DestinationUsagePolicy[] = [];
  for (const p of policies) {
    let project: Awaited<ReturnType<typeof repos.project.findById>> = undefined;
    if (p.projectId) {
      if (!projectCache.has(p.projectId)) projectCache.set(p.projectId, await repos.project.findById(p.projectId));
      project = projectCache.get(p.projectId);
    }
    let service: Awaited<ReturnType<typeof repos.service.findById>> = undefined;
    if (p.serviceId) {
      if (!serviceCache.has(p.serviceId)) serviceCache.set(p.serviceId, await repos.service.findById(p.serviceId));
      service = serviceCache.get(p.serviceId);
    }
    // A moved policy may have a newer run in another destination. Only show
    // outcomes from storage this page actually represents.
    const lastRun = await repos.backupRun.latestByPolicy(p.id, id);
    out.push({
      policyId: p.id,
      sourceKind: p.sourceKind,
      projectId: p.projectId,
      projectName: project?.name ?? null,
      projectSlug: project?.slug ?? null,
      serviceId: p.serviceId,
      serviceName: service?.name ?? null,
      mailServerId: p.mailServerId,
      payloadKind: p.payloadKind,
      cronExpression: p.cronExpression,
      enabled: p.enabled,
      lastRun: lastRun
        ? {
            id: lastRun.id,
            status: lastRun.status,
            startedAt: lastRun.startedAt.toISOString(),
            finishedAt: lastRun.finishedAt?.toISOString() ?? null,
            bytesTransferred: lastRun.bytesTransferred,
          }
        : null,
    });
  }
  return { destination, policies: out };
}

/** Actual runs, independent of whether their policy still points here or exists.
 *  One bounded read model serves HTTP, native/desktop, and both dashboard views. */
export async function listDestinationHistory(
  ctx: RequestContext,
  destinationId: string | undefined,
  input: ListBackupDestinationRunsInput = {},
): Promise<BackupDestinationHistory> {
  if (destinationId) await getDestination(ctx, destinationId);
  const limit = input.limit ?? 10;
  const rows = await repos.backupRun.listWithSources(ctx.organizationId, {
    destinationId, before: input.before, limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  return {
    nextCursor: rows.length > limit ? page.at(-1)!.id : null,
    runs: page.map((row) => ({
      id: row.id, destinationId: row.destinationId, destinationName: row.destinationName,
      projectId: row.projectId, projectName: row.projectName, serviceId: row.serviceId, serviceName: row.serviceName,
      mailServerId: row.mailServerId, mailServerName: row.mailServerName, sourceKind: row.sourceKind,
      status: row.status as BackupDestinationHistory["runs"][number]["status"],
      triggeredBy: row.triggeredBy, startedAt: row.startedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
      bytesTransferred: row.bytesTransferred, errorMessage: row.errorMessage,
      // Project only display fields. Artifact metadata may contain commands
      // and secrets needed for restore; those never belong in an overview.
      payloads: (row.artifacts ?? []).flatMap((value) => {
        if (!value || typeof value !== "object") return [];
        const artifact = value as Record<string, unknown>;
        if (typeof artifact.payloadKind !== "string") return [];
        const metadata = artifact.metadata as Record<string, unknown> | null;
        const storage = metadata?.storage as { format?: unknown } | null;
        return [{
          kind: artifact.payloadKind,
          volumeTarget: typeof metadata?.volumeTarget === "string" ? metadata.volumeTarget : null,
          incremental: storage?.format === "chunks-v1",
        }];
      }),
    })),
  };
}

/**
 * The serverId on an openship_server destination MUST belong to the calling org.
 *
 * It arrives from the request body, and the destination is what a backup SSHes into —
 * so an unchecked id lets a caller point their own destination at a victim's box and
 * read or write it with the victim's stored credentials.
 *
 * Shared by create and update on purpose: the check used to live inline in create
 * only, and update simply dropped the field. Carrying it on the patch without this
 * would have turned a silent no-op into that exact hole.
 */
async function assertServerUsable(
  ctx: RequestContext,
  serverId: string | null | undefined,
): Promise<void> {
  if (!serverId) {
    throw new Error("openship_server destinations require a serverId");
  }
  const server = await repos.server.get(serverId);
  if (!server) {
    throw new Error("Server not accessible");
  }
  // Cross-org check when the server has an org stamp; rows without one fall through.
  const stamped = (server as { organizationId?: string | null }).organizationId;
  if ("organizationId" in server && stamped && stamped !== ctx.organizationId) {
    throw new Error("Server not accessible");
  }
}

export async function createDestination(
  ctx: RequestContext,
  input: CreateDestinationInput,
): Promise<SerializedDestination> {
  await validateInput(input);
  if (input.managed) {
    const { createManagedDestination } = await import("./managed-storage");
    return serializeDestination(await createManagedDestination(ctx, input, input.managed));
  }

  if (input.kind === "openship_server") {
    await assertServerUsable(ctx, input.serverId);
  }

  // Uniqueness check (DB has a partial unique index but we want a clean
  // error message before hitting the constraint).
  const existing = await repos.backupDestination.findByNameInOrganization(
    ctx.organizationId,
    input.name,
  );
  if (existing) {
    throw new Error(`A destination named "${input.name}" already exists`);
  }

  const id = `bkd_${crypto.randomUUID()}`;
  const row = await repos.backupDestination.create({
    id,
    organizationId: ctx.organizationId,
    name: input.name,
    kind: input.kind,
    endpoint: input.endpoint ?? null,
    region: input.region ?? null,
    bucket: input.bucket ?? null,
    pathPrefix: input.pathPrefix ?? null,
    sshHost: input.sshHost ?? null,
    sshPort: input.sshPort ?? null,
    sshUser: input.sshUser ?? null,
    serverId: input.serverId ?? null,
    accessKeyIdEnc: encryptSecretField(input.accessKeyId ?? null),
    secretAccessKeyEnc: encryptSecretField(input.secretAccessKey ?? null),
    sftpPasswordEnc: encryptSecretField(input.sftpPassword ?? null),
    sftpPrivateKeyEnc: encryptSecretField(input.sftpPrivateKey ?? null),
    sftpKeyPassphraseEnc: encryptSecretField(input.sftpKeyPassphrase ?? null),
    isDefault: input.isDefault ?? false,
  });
  return serializeDestination(row);
}

/** Resolve the same connection for edits and draft checks. Null explicitly
 * selects the provider default, including AWS and SSH port 22. */
function destinationConnection(stored: BackupDestination | null, input: UpdateDestinationInput) {
  return {
    endpoint: input.endpoint === undefined ? stored?.endpoint ?? null : input.endpoint,
    region: input.region === undefined ? stored?.region ?? null : input.region,
    bucket: input.bucket === undefined ? stored?.bucket ?? null : input.bucket,
    sshHost: input.sshHost === undefined ? stored?.sshHost ?? null : input.sshHost,
    sshPort: input.sshPort === undefined ? stored?.sshPort ?? null : input.sshPort,
    sshUser: input.sshUser === undefined ? stored?.sshUser ?? null : input.sshUser,
  };
}

function s3Origin(endpoint: string | null) {
  if (endpoint === null) return null;
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Expected an HTTP or HTTPS storage endpoint.");
  return url.origin;
}

/** Only reuse stored credentials while their connection identity is unchanged. */
function requiresFreshCredentials(
  stored: BackupDestination,
  target: ReturnType<typeof destinationConnection>,
  input: UpdateDestinationInput,
): boolean {
  if (stored.kind === "sftp") {
    const moved = target.sshHost?.toLowerCase() !== stored.sshHost?.toLowerCase() ||
      (target.sshPort ?? 22) !== (stored.sshPort ?? 22) || target.sshUser !== stored.sshUser;
    if (moved && !(input.sftpPassword || input.sftpPrivateKey))
      throw new Error("Enter a password or private key for the new SFTP connection.");
    return moved;
  }
  if (stored.kind === "s3_compatible") {
    const moved = (target.endpoint !== stored.endpoint && s3Origin(target.endpoint) !== s3Origin(stored.endpoint)) ||
      (target.endpoint === null && (target.region !== stored.region || target.bucket !== stored.bucket));
    if (moved && !(input.accessKeyId && input.secretAccessKey))
      throw new Error("Enter both access keys for the new S3 connection.");
    return moved;
  }
  return false;
}

export async function updateDestination(
  ctx: RequestContext,
  id: string,
  patch: UpdateDestinationInput,
): Promise<SerializedDestination> {
  const existing = await repos.backupDestination.findById(id);
  assertResourceInOrg(existing, "Destination", ctx.organizationId, id);

  if ((existing.managedProvider || existing.managedCredentialId) &&
      Object.keys(patch).some(key => key !== "name" && key !== "isDefault"))
    throw new Error("Only the name and default setting can change for managed backup storage.");

  // Re-validate on PATCH: for the `local` kind, every endpoint change
  // must clear validateLocalEndpoint() so the path stays inside BACKUP_LOCAL_ROOT.
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new Error("Name is required");
    if (patch.name.length > 80) throw new Error("Name is too long (max 80 chars)");
  }
  if (existing.kind === "local" && patch.endpoint !== undefined) {
    if (!patch.endpoint) {
      throw new Error("Local destinations require an absolute filesystem path");
    }
    await validateLocalEndpoint(patch.endpoint);
  }
  const connection = destinationConnection(existing, patch);
  const replaceCredentials = requiresFreshCredentials(existing, connection, patch);
  await assertDestinationTargetPublic({ kind: existing.kind, ...connection });

  // Encrypt only the credential fields that are explicitly set in the
  // patch. undefined = leave unchanged; null = clear; string = replace.
  const update: Parameters<typeof repos.backupDestination.update>[1] = {};
  if (patch.name !== undefined) update.name = patch.name;
  if (patch.endpoint !== undefined) update.endpoint = connection.endpoint;
  if (patch.region !== undefined) update.region = connection.region;
  if (patch.bucket !== undefined) update.bucket = connection.bucket;
  if (patch.pathPrefix !== undefined) update.pathPrefix = patch.pathPrefix;
  if (patch.sshHost !== undefined) update.sshHost = connection.sshHost;
  if (patch.sshPort !== undefined) update.sshPort = connection.sshPort;
  if (patch.sshUser !== undefined) update.sshUser = connection.sshUser;
  if (patch.isDefault !== undefined) update.isDefault = patch.isDefault;
  if (patch.serverId !== undefined) {
    // Was dropped entirely: retargeting an openship_server destination at a different
    // box was a no-op the UI confirmed as saved, and every later run kept going to the
    // old machine. Clearing it is refused rather than stored — `toAdapterRow` calls a
    // serverId-less openship_server row corrupted state and every run on it fails.
    if (existing.kind === "openship_server") {
      await assertServerUsable(ctx, patch.serverId);
      update.serverId = patch.serverId;
    } else if (patch.serverId) {
      throw new Error(`A ${existing.kind} destination does not have a server`);
    }
  }

  // Changing a connection replaces the whole credential set, including unused
  // authentication methods and the passphrase belonging to the previous key.
  if (replaceCredentials || patch.accessKeyId !== undefined) update.accessKeyIdEnc = encryptSecretField(patch.accessKeyId);
  if (replaceCredentials || patch.secretAccessKey !== undefined) update.secretAccessKeyEnc = encryptSecretField(patch.secretAccessKey);
  if (replaceCredentials || patch.sftpPassword !== undefined) update.sftpPasswordEnc = encryptSecretField(patch.sftpPassword);
  if (replaceCredentials || patch.sftpPrivateKey !== undefined) update.sftpPrivateKeyEnc = encryptSecretField(patch.sftpPrivateKey);
  if (replaceCredentials || patch.sftpKeyPassphrase !== undefined) update.sftpKeyPassphraseEnc = encryptSecretField(patch.sftpKeyPassphrase);

  const row = await repos.backupDestination.update(id, update, existing);
  if (!row) throw new Error("Destination not found");
  return serializeDestination(row);
}

export async function deleteDestination(ctx: RequestContext, id: string): Promise<void> {
  const row = await repos.backupDestination.findById(id);
  assertResourceInOrg(row, "Destination", ctx.organizationId, id);

  const result = await repos.backupDestination.softDelete(id);
  if (!result.ok) {
    throw new Error(result.reason);
  }
}

// ─── Preflight ───────────────────────────────────────────────────────────────

export async function preflightDestination(
  ctx: RequestContext,
  id: string,
): Promise<{ ok: boolean; reason?: string; code?: ConnectivityCode }> {
  const row = await repos.backupDestination.findById(id);
  assertResourceInOrg(row, "Destination", ctx.organizationId, id);

  try {
    // Local destinations: run the same disabled/sandbox gate as create/update so a
    // disabled instance or an out-of-root path returns the clean policy message
    // instead of a raw fs error (ENOENT/EACCES) leaking from the adapter's mkdir.
    if (row.kind === "local") await validateLocalEndpoint(row.endpoint ?? "");
    // SSRF (CLOUD_MODE): the saved endpoint/sshHost may have been PATCHed to an
    // internal target after create — re-guard s3/sftp before dialing.
    await assertDestinationTargetPublic({ kind: row.kind, endpoint: row.endpoint, sshHost: row.sshHost });
    const adapterRow = await toAdapterRow(row);
    const result = await runConnectivityCheck("backup-destination", adapterRow);
    await repos.backupDestination.setLastVerified(
      id,
      result.ok,
      result.ok ? undefined : result.message,
    );
    return result.ok
      ? { ok: true, code: result.code }
      : { ok: false, reason: result.message, code: result.code };
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/backup-destinations/destination.service");
    const reason = safeErrorMessage(err);
    await repos.backupDestination.setLastVerified(id, false, reason);
    return { ok: false, reason };
  }
}

/**
 * Preflight an UNSAVED destination — the "Test connection" button in the create/
 * edit modal. Builds an ephemeral adapter row from the submitted input (nothing
 * is persisted) and runs the same probe as {@link preflightDestination}. When
 * editing (`existingId` set), secret fields left blank fall back to the stored
 * ciphertext so a user can test without re-typing credentials.
 */
export async function preflightDraft(
  ctx: RequestContext,
  input: CreateDestinationInput,
  existingId?: string,
): Promise<{ ok: boolean; reason?: string; code?: ConnectivityCode }> {
  let stored: BackupDestination | null = null;
  if (existingId) {
    stored = (await repos.backupDestination.findById(existingId)) ?? null;
    assertResourceInOrg(stored, "Destination", ctx.organizationId, existingId);
  }

  if (input.managed || stored?.managedProvider || stored?.managedCredentialId)
    throw new Error("Use the saved destination to test managed storage.");

  if (stored && stored.kind !== input.kind) throw new Error("A saved destination cannot change type.");
  const connection = destinationConnection(stored, input);
  const reusable = stored && !requiresFreshCredentials(stored, connection, input) ? stored : null;
  await assertDestinationTargetPublic({ kind: input.kind, ...connection });

  // Non-secret: prefer the submitted value, else the stored one. Blank ("") is
  // treated as "not provided" so it never blanks a stored field mid-test.
  const val = (v: string | null | undefined, kept: string | null): string | null =>
    v != null && v !== "" ? v : kept;
  // Secret: a typed value is encrypted now; blank keeps the stored ciphertext.
  const enc = (v: string | null | undefined, kept: string | null): string | null =>
    v ? encryptSecretField(v) : kept;

  let adapterRow: BackupDestinationRow;
  try {
    if (input.kind === "openship_server") {
      const serverId = input.serverId ?? stored?.serverId ?? null;
      if (!serverId) return { ok: false, reason: "Select a server to test" };
      adapterRow = await hydrateServerAdapterRow({
        id: existingId ?? "bkd_draft",
        organizationId: ctx.organizationId,
        name: input.name || "draft",
        pathPrefix: val(input.pathPrefix, stored?.pathPrefix ?? null),
        serverId,
      });
    } else {
      adapterRow = {
        id: existingId ?? "bkd_draft",
        organizationId: ctx.organizationId,
        name: input.name || "draft",
        kind: input.kind,
        ...connection,
        pathPrefix: val(input.pathPrefix, stored?.pathPrefix ?? null),
        serverId: null,
        accessKeyIdEnc: enc(input.accessKeyId, reusable?.accessKeyIdEnc ?? null),
        secretAccessKeyEnc: enc(input.secretAccessKey, reusable?.secretAccessKeyEnc ?? null),
        sftpPasswordEnc: enc(input.sftpPassword, reusable?.sftpPasswordEnc ?? null),
        sftpPrivateKeyEnc: enc(input.sftpPrivateKey, reusable?.sftpPrivateKeyEnc ?? null),
        sftpKeyPassphraseEnc: enc(input.sftpKeyPassphrase, reusable?.sftpKeyPassphraseEnc ?? null),
      };
    }
    // Local destinations: gate on the disabled/sandbox policy first (same as
    // create/update) so "Test connection" surfaces the clean message rather than a
    // raw mkdir ENOENT/EACCES from the adapter.
    if (adapterRow.kind === "local") await validateLocalEndpoint(adapterRow.endpoint ?? "");
    const result = await runConnectivityCheck("backup-destination", adapterRow);
    return result.ok
      ? { ok: true, code: result.code }
      : { ok: false, reason: result.message, code: result.code };
  } catch (err) {
    observeCaughtError(err, "platform/engine/modules/backup-destinations/destination.service");
    return { ok: false, reason: safeErrorMessage(err) };
  }
}

// ─── Validation ──────────────────────────────────────────────────────────────

/**
 * SaaS SSRF guard: an authed org member must not aim a destination's
 * connectivity check / upload at the control plane's own network (loopback /
 * RFC1918 / 169.254 metadata / …). Self-hosted operators legitimately back up
 * to their LAN, so this only applies on the multi-tenant SaaS (CLOUD_MODE).
 */
async function assertDestinationTargetPublic(input: {
  kind: string;
  endpoint?: string | null;
  sshHost?: string | null;
}): Promise<void> {
  if (!env.CLOUD_MODE) return;
  if (input.kind === "s3_compatible" && input.endpoint) {
    await assertPublicUrl(input.endpoint, { allowHttp: true });
  } else if (input.kind === "sftp" && input.sshHost) {
    await assertPublicHost(input.sshHost);
  }
}

async function validateInput(input: CreateDestinationInput): Promise<void> {
  if (!input.name?.trim()) throw new Error("Name is required");
  if (input.name.length > 80) throw new Error("Name is too long (max 80 chars)");
  if (input.managed) {
    if (input.kind !== "s3_compatible" ||
        Object.keys(input).some(key => !["name", "kind", "managed", "region", "isDefault"].includes(key)))
      throw new Error("The cloud connection supplies the bucket, endpoint and credentials.");
    return;
  }
  await assertDestinationTargetPublic(input);

  switch (input.kind) {
    case "s3_compatible":
      if (!input.bucket) throw new Error("S3 destinations require a bucket");
      if (!input.accessKeyId || !input.secretAccessKey) {
        throw new Error("S3 destinations require access credentials");
      }
      break;
    case "sftp":
      if (!input.sshHost) throw new Error("SFTP destinations require sshHost");
      if (!input.sshUser) throw new Error("SFTP destinations require sshUser");
      if (!input.sftpPassword && !input.sftpPrivateKey) {
        throw new Error("SFTP destinations require a password or private key");
      }
      break;
    case "openship_server":
      if (!input.serverId) {
        throw new Error("openship_server destinations require a serverId");
      }
      break;
    case "local":
      if (!input.endpoint) {
        throw new Error("Local destinations require an absolute filesystem path");
      }
      await validateLocalEndpoint(input.endpoint);
      break;
    case "http_upload":
      throw new Error("http_upload destinations are not yet supported");
    default:
      throw new Error(`Unknown destination kind: ${String(input.kind)}`);
  }
}
