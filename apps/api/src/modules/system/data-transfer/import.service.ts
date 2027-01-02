/**
 * Scoped control-plane import. Validates the envelope, opens the secret bundle FIRST
 * (a wrong passphrase aborts before any DB write), restores the dump under the
 * migration lock, then re-encrypts each secret under THIS instance's key. The
 * row restore and those secret writes share one database transaction.
 *
 *   wipe  — truncate + insert everything; re-hydrate every restored row.
 *   merge — insert new rows only (singleton/auth rows kept via onConflictDoNothing);
 *           re-hydrate ONLY rows this import actually inserted, so a pre-existing
 *           row's own secrets are never clobbered.
 * Project imports additionally resolve destination identities and allow explicit
 * updates to matching project records; they can never wipe an instance.
 */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import {
  db,
  assertDumpSchemaCompatible,
  eq,
  inArray,
  restoreSubgraphInTransaction,
  schema,
  transferProject,
  type DatabaseTransaction,
} from "@repo/db";

import { reconcileRuntimeStateAfterImport } from "../../../lib/database-runtime-state";
import { rebindLocalUserAfterInstanceRestore } from "../../../lib/local-user";
import { reassertMigrationLockAfterRestore, withMigrationLock } from "../migration/migration-lock";
import { assertInstanceTransferAllowed } from "./instance-access";
import { openTransferSecrets, transferSecretsRequirePassphrase } from "./passphrase-crypto";
import { sealForInstance } from "./secret-codec";
import { SECRET_COLUMNS, stripTransferSecrets, type SecretColumn } from "./secret-registry";
import {
  planProjectImport,
  ProjectImportError,
  remapProjectSecrets,
  removeReplacedProjectRows,
  validateImportSelection,
  type ImportContext,
} from "./project-import";
import { summarizeExportCounts } from "./selection";
import { transferServer } from "./export.service";
import type {
  DataTransferFile,
  ImportMode,
  ImportResult,
  SecretBundle,
  SecretEntry,
  ImportSelection,
  ImportPreview,
} from "./types";

export class InvalidTransferFileError extends Error {
  readonly code = "INVALID_TRANSFER_FILE" as const;
  constructor(message: string) {
    super(message);
    this.name = "InvalidTransferFileError";
  }
}

/**
 * Singleton + auth/identity tables that always exist on any install. On MERGE
 * we keep the destination's own copies (onConflictDoNothing) rather than fail
 * on their guaranteed PK collision, and we never re-hydrate secrets onto them.
 */
const SINGLETON_AND_AUTH = [
  "instance_settings",
  "user",
  "account",
  "passkey",
  "two_factor",
  "session",
  "organization",
  "member",
  "invitation",
  "invitation_pending_grant",
  "resource_grant",
  "user_settings",
  "job",
];

const SECRET_SPEC_BY_KEY = new Map<string, SecretColumn>(
  SECRET_COLUMNS.map((spec) => [`${spec.sqlName}.${spec.column}`, spec]),
);

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

export function assertValidEnvelope(file: DataTransferFile): void {
  if (
    !file ||
    (file.kind !== "openship-instance-export" && file.kind !== "openship-project-export")
  ) {
    throw new InvalidTransferFileError("Not an Openship export file.");
  }
  if (![1, 2, 3, 4].includes(file.envelopeVersion)) {
    throw new InvalidTransferFileError(
      `Unsupported export version ${file.envelopeVersion}; this build reads versions 1–4. Update the destination before importing a newer export.`,
    );
  }
  if (
    (file.kind === "openship-instance-export" && file.dump?.scope?.kind !== "instance") ||
    (file.kind === "openship-project-export" && file.dump?.scope?.kind !== "project")
  ) {
    throw new InvalidTransferFileError("The export scope does not match its contents.");
  }
  if (
    file.dump.formatVersion !== 1 ||
    !file.dump.tables ||
    typeof file.dump.tables !== "object" ||
    Array.isArray(file.dump.tables) ||
    Object.values(file.dump.tables).some(
      (rows) =>
        !Array.isArray(rows) ||
        rows.some((row) => !row || typeof row !== "object" || Array.isArray(row)),
    )
  ) {
    throw new InvalidTransferFileError("The export contains an invalid database snapshot.");
  }
  if (file.envelopeVersion >= 4) {
    try {
      assertDumpSchemaCompatible(file.dump);
    } catch (error) {
      observeCaughtError(error, "api/modules/system/data-transfer/import.service");
      throw new InvalidTransferFileError(error instanceof Error ? error.message : "This export requires a newer destination build.");
    }
  }
  if (file.secrets) {
    if (typeof file.secrets !== "object" || Array.isArray(file.secrets)) {
      throw new InvalidTransferFileError("The credential bundle is invalid.");
    }
    if ("encoding" in file.secrets) {
      if (
        file.secrets.encoding !== "plaintext" ||
        (file.envelopeVersion !== 3 && file.envelopeVersion !== 4) ||
        (file.envelopeVersion === 3 && file.kind !== "openship-project-export") ||
        "kdf" in file.secrets || "blob" in file.secrets
      ) {
        throw new InvalidTransferFileError("Plaintext credentials require a version 4 export or a legacy version 3 project export.");
      }
      assertValidSecretBundle(file.secrets);
    }
  }
  if (
    file.manifest &&
    (!Array.isArray(file.manifest.projects) ||
      !Array.isArray(file.manifest.servers) ||
      !Array.isArray(file.manifest.cloudAccounts) ||
      !Array.isArray(file.manifest.warnings) ||
      file.manifest.warnings.some((warning) => typeof warning !== "string") ||
      file.manifest.servers.some(
        (server) =>
          !server ||
          typeof server.id !== "string" ||
          typeof server.host !== "string" ||
          typeof server.name !== "string" ||
          !Number.isSafeInteger(server.port) ||
          server.port < 1 ||
          server.port > 65535 ||
          typeof server.isLocal !== "boolean" ||
          typeof server.included !== "boolean" ||
          typeof server.hasCredentials !== "boolean" ||
          (server.jumpHost !== undefined &&
            server.jumpHost !== null &&
            typeof server.jumpHost !== "string"),
      ) ||
      file.manifest.cloudAccounts.some(
        (account) =>
          !account ||
          typeof account.organizationId !== "string" ||
          (account.email !== null && typeof account.email !== "string"),
      ))
  ) {
    throw new InvalidTransferFileError("The export manifest is invalid.");
  }
}

function assertValidSecretBundle(bundle: SecretBundle | null): void {
  if (!bundle) return;
  if (bundle.version !== 1 || !Array.isArray(bundle.entries)) {
    throw new InvalidTransferFileError("The credential bundle is invalid.");
  }
  const schemes = new Set(["scalar", "enc1", "map", "notification-config", "plaintext", "json", "better-auth"]);
  const seen = new Set<string>();
  for (const entry of bundle.entries) {
    if (
      !entry ||
      typeof entry.table !== "string" ||
      typeof entry.id !== "string" ||
      typeof entry.column !== "string" ||
      !schemes.has(entry.scheme)
    ) {
      throw new InvalidTransferFileError("The credential bundle contains an invalid entry.");
    }
    const knownSpec = SECRET_SPEC_BY_KEY.get(`${entry.table}.${entry.column}`);
    if (!knownSpec) {
      throw new InvalidTransferFileError("This export contains an unsupported credential field. Update the destination before importing.");
    }
    const key = JSON.stringify([entry.table, entry.id, entry.column]);
    if (seen.has(key)) throw new InvalidTransferFileError("The credential bundle contains duplicate entries for the same field.");
    seen.add(key);
    if (knownSpec && entry.scheme !== knownSpec.scheme) {
      throw new InvalidTransferFileError(
        "The credential bundle does not match the destination schema.",
      );
    }
    const validValue =
      entry.scheme === "json"
        ? entry.json === null || typeof entry.json === "object"
        : entry.scheme === "map"
          ? entry.map === null || isStringRecord(entry.map)
          : entry.scheme === "notification-config"
            ? entry.config === null || isStringRecord(entry.config)
            : entry.value === null || typeof entry.value === "string";
    if (!validValue) {
      throw new InvalidTransferFileError("The credential bundle contains an invalid secret value.");
    }
  }
}

export async function previewInstanceImport(opts: {
  file: DataTransferFile;
  selection?: ImportSelection;
  context: ImportContext;
}): Promise<ImportPreview> {
  assertInstanceTransferAllowed();
  assertValidEnvelope(opts.file);
  validateImportSelection(opts.selection);
  const scope =
    opts.selection?.scope ??
    (opts.file.kind === "openship-project-export" ? "projects" : "instance");
  if (scope === "projects")
    return (await planProjectImport(opts.file, { ...opts.selection, scope }, opts.context)).preview;
  if (opts.file.kind === "openship-project-export")
    throw new ProjectImportError(
      "A project archive cannot replace an instance. Choose project import.",
    );
  const servers = await db.select().from(schema.servers);
  return {
    scope,
    projects: (opts.file.dump.tables.project ?? []).map((row) => ({
      ...transferProject(row),
      action: "create" as const,
    })),
    servers: (opts.file.dump.tables.servers ?? []).map((row) => ({
      ...transferServer(row),
      action: "create" as const,
    })),
    availableServers: servers
      .filter((row) => row.purpose === "deployment" && (!row.organizationId || row.organizationId === opts.context.organizationId))
      .map((row) => transferServer(row)),
    history: summarizeExportCounts(
      Object.fromEntries(
        Object.entries(opts.file.dump.tables).map(([name, rows]) => [name, rows.length]),
      ),
    ).history,
    rows: Object.values(opts.file.dump.tables).reduce((n, rows) => n + rows.length, 0),
    hasSecrets: !!opts.file.secrets,
    requiresPassphrase: transferSecretsRequirePassphrase(opts.file.secrets),
    warnings: opts.file.manifest?.warnings ?? [],
    blockers: [],
  };
}

export async function importInstance(opts: {
  file: DataTransferFile;
  passphrase?: string;
  mode: ImportMode;
  selection?: ImportSelection;
  context?: ImportContext;
  onBeforeCommit?: (tx: DatabaseTransaction, result: ImportResult) => Promise<void>;
}): Promise<ImportResult> {
  assertInstanceTransferAllowed();
  assertValidEnvelope(opts.file);
  return importPreparedInstance({
    file: opts.file,
    secrets:
      opts.selection?.includeSecrets === false
        ? null
        : openTransferSecrets(opts.file.secrets, opts.passphrase),
    mode: opts.mode,
    selection: opts.selection,
    context: opts.context,
    onBeforeCommit: opts.onBeforeCommit,
  });
}

/** Restore a snapshot whose credential bundle has already been authenticated. */
export async function importPreparedInstance(opts: {
  file: DataTransferFile;
  secrets: SecretBundle | null;
  mode: ImportMode;
  selection?: ImportSelection;
  context?: ImportContext;
  onBeforeCommit?: (tx: DatabaseTransaction, result: ImportResult) => Promise<void>;
}): Promise<ImportResult> {
  assertInstanceTransferAllowed();
  const { mode } = opts;
  let file = opts.file;
  let bundle = opts.selection?.includeSecrets === false ? null : opts.secrets;
  assertValidEnvelope(file);
  assertValidSecretBundle(bundle);
  validateImportSelection(opts.selection);
  if (opts.selection?.includeSecrets === false) {
    file = {
      ...file,
      dump: {
        ...file.dump,
        tables: Object.fromEntries(
          Object.entries(file.dump.tables).map(([name, rows]) => [
            name,
            rows.map((row) => ({ ...row })),
          ]),
        ),
      },
    };
    stripTransferSecrets(file.dump.tables);
  }
  const projectScope =
    opts.selection?.scope === "projects" || file.kind === "openship-project-export";
  if (file.kind === "openship-project-export" && opts.selection?.scope === "instance")
    throw new ProjectImportError("A project archive cannot replace an instance.");
  if (projectScope && mode === "wipe")
    throw new ProjectImportError(
      "Project imports cannot wipe an instance. Use merge with project overwrite options.",
    );
  if (projectScope && !opts.context)
    throw new ProjectImportError(
      "Project import requires a destination workspace. Import this archive from Settings on the destination.",
    );

  const secretsSkipped = !bundle;
  const sealedServerAuth = new Map<string, string>();

  // Refuse an incomplete account restore before touching the destination. A
  // missing factor must neither lock out the owner nor silently disable 2FA.
  if (!projectScope) {
    // Restricted hosts have an immediate credential constraint. Never insert
    // ciphertext from the wire or temporarily create a deployment server.
    for (const server of file.dump.tables.servers ?? []) {
      if (server.purpose !== "build_only" && server.purpose !== "migration_source") continue;
      const column = server.sshAuthMethod === "key" ? "sshPrivateKey" : "sshPassword";
      const entry = bundle?.entries.find(e => e.table === "servers" && e.id === server.id && e.column === column);
      if (!entry?.value)
        throw new InvalidTransferFileError("Include SSH credentials to restore build servers and migration sources.");
      const sealed = await sealForInstance(SECRET_SPEC_BY_KEY.get(`servers.${column}`)!, entry);
      sealedServerAuth.set(entry.id, sealed as string);
    }
    for (const user of file.dump.tables.user ?? []) {
      if (user.twoFactorEnabled !== true) continue;
      const factor = file.dump.tables.two_factor?.find(row => row.userId === user.id);
      if (!factor || !["secret", "backupCodes"].every(column => bundle?.entries.some(entry =>
        entry.table === "two_factor" && entry.id === factor.id && entry.column === column &&
        entry.scheme === "better-auth" && typeof entry.value === "string" && entry.value.length > 0,
      ))) {
        throw new InvalidTransferFileError(
          "This instance contains accounts with two-factor authentication. Include their credentials when exporting and importing, or transfer projects only.",
        );
      }
    }
  }

  let rowsRestored = 0;

  // Local-folder (localPath / folder-upload) projects carry a SOURCE-machine path
  // that won't exist on this install — surface them so the operator re-points or
  // re-deploys instead of hitting a "folder not found" on the next deploy.
  let localPathProjects = (file.dump.tables["project"] ?? [])
    .filter((r) => typeof r.localPath === "string" && (r.localPath as string).trim() !== "")
    .map((r) => ({ slug: String(r.slug ?? r.id ?? "?"), localPath: String(r.localPath) }));

  let secretsRehydrated = 0;
  let projectPreview: ImportPreview | undefined;

  await withMigrationLock(async () => {
    await db.transaction(async (rawTx) => {
      const tx = rawTx as DatabaseTransaction;
      let updateTables: string[] | undefined;
      let retargetedDeployments: string[] = [];
      let replacementRows = new Map<string, string[]>();
      if (projectScope) {
        const plan = await planProjectImport(
          file,
          { ...opts.selection, scope: "projects" },
          opts.context!,
          tx,
        );
        if (plan.preview.blockers.length)
          throw new ProjectImportError(plan.preview.blockers.join("\n"));
        projectPreview = plan.preview;
        file = { ...file, dump: plan.dump };
        bundle = remapProjectSecrets(bundle, plan);
        updateTables = plan.updateTables;
        retargetedDeployments = [...plan.retargetedDeployments];
        replacementRows = plan.replacementRows;
        localPathProjects = (file.dump.tables.project ?? [])
          .filter((row) => row.localPath)
          .map((row) => ({ slug: String(row.slug), localPath: String(row.localPath) }));
      }
      const writtenIds = new Map<string, Set<string>>();
      const writtenRows = { count: 0 };
      const preserveColumns: Record<string, string[]> = {};
      for (const spec of SECRET_COLUMNS) (preserveColumns[spec.sqlName] ??= []).push(spec.column);

      await restoreSubgraphInTransaction(tx, file.dump, {
        mode,
        mergeConflictSkip: mode === "merge" ? SINGLETON_AND_AUTH : undefined,
        mergeConflictUpdate: updateTables,
        mergePreserveColumns: preserveColumns,
        sealedServerAuth,
        writtenIds,
        writtenRows,
      });
      rowsRestored = writtenRows.count;
      if (mode === "wipe" && !projectScope) await rebindLocalUserAfterInstanceRestore(tx);
      await removeReplacedProjectRows(tx, replacementRows);
      // Unlike an ordinary overwrite, a changed host invalidates even the
      // destination's previous frozen runtime snapshot. Its secrets must not
      // reintroduce source-host bindings later in this transaction.
      for (let i = 0; i < retargetedDeployments.length; i += 5_000) {
        await tx
          .update(schema.deployment)
          .set({ meta: null })
          .where(inArray(schema.deployment.id, retargetedDeployments.slice(i, i + 5_000)));
      }

      if (bundle) {
        // Group secret entries by row so a row with several secret columns
        // (backup_destination, servers) gets one UPDATE.
        type RowPatch = {
          spec: SecretColumn;
          entries: Array<{ spec: SecretColumn; entry: SecretEntry }>;
        };
        const rows = new Map<string, RowPatch>();
        for (const entry of bundle.entries) {
          if (!writtenIds.get(entry.table)?.has(entry.id)) continue;
          const spec = SECRET_SPEC_BY_KEY.get(`${entry.table}.${entry.column}`);
          if (!spec) continue;
          const key = `${entry.table}::${entry.id}`;
          const patch = rows.get(key) ?? { spec, entries: [] };
          patch.entries.push({ spec, entry });
          rows.set(key, patch);
        }

        for (const { spec: rowSpec, entries } of rows.values()) {
          const id = entries[0]!.entry.id;

          // Merge notification secrets into the source's public configuration.
          // A destination row may have kept its old secret-bearing column during
          // the upsert; using it here would also retain outdated public settings.
          let currentCell: unknown;
          if (entries.some((e) => e.spec.scheme === "notification-config")) {
            const column = entries.find((e) => e.spec.scheme === "notification-config")!.spec.column;
            currentCell = file.dump.tables[rowSpec.sqlName]?.find((row) => row.id === id)?.[column];
          }

          const set: Record<string, unknown> = {};
          for (const { spec, entry } of entries) {
            set[spec.column] = await sealForInstance(spec, entry, currentCell);
          }
          const updated = await tx
            .update(rowSpec.table)
            .set(set)
            .where(eq(rowSpec.pk, id))
            .returning();
          if (updated.length > 0) secretsRehydrated += 1;
        }
      }

      await opts.onBeforeCommit?.(tx, {
        mode,
        rowsRestored,
        secretsRehydrated,
        secretsSkipped,
        localPathProjects,
        ...(projectPreview ? projectResult(projectPreview) : {}),
      });

      // A wipe replaces instance_settings, including the row carrying the lock
      // acquired above. Reassert it as the final transactional write so no new
      // mutation can enter between commit and runtime-state reconciliation.
      await reassertMigrationLockAfterRestore(tx);
    });

    // The database commit is the atomic boundary. Everything cached above it
    // must now forget the previous instance before the quiesce lock is released.
    // This hook owns its own error handling: a committed destructive import must
    // never be reported as failed/retryable.
    await reconcileRuntimeStateAfterImport();
  });

  return {
    mode,
    rowsRestored,
    secretsRehydrated,
    secretsSkipped,
    localPathProjects,
    ...(projectPreview ? projectResult(projectPreview) : {}),
  };
}

function projectResult(preview: ImportPreview) {
  return {
    warnings: preview.warnings,
    projectsCreated: preview.projects.filter((row) => row.action === "create").length,
    projectsUpdated: preview.projects.filter((row) => row.action === "overwrite").length,
    projectsSkipped: preview.projects.filter((row) => row.action === "skip").length,
  };
}
