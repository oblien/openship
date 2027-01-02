import type { VmComputeProvider } from "@repo/core";
import { sql } from "drizzle-orm";
import { jsonb, pgTable, text, integer, bigint, timestamp, boolean, check, foreignKey, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./organization";
import { credential } from "./credential";
import { cloudWorkspace } from "./cloud-workspace";

// ─── Servers ─────────────────────────────────────────────────────────────────

/**
 * Execution hosts. Existing hosts use local/SSH connections; a workspace-bound
 * host uses the owning Cloud workspace's provider connection and runtime.
 *
 * Only deployment rows can host projects and infrastructure.
 *
 * The lone exception is `isLocal`: exactly one row (auto-created on boot when
 * OpenShip runs ON a server) represents the host OpenShip itself sits on. It is
 * resolved to the LOCAL host executor (createHostExecutor) instead of SSH, so
 * its ssh* fields are display placeholders and never dialed.
 */
export const servers = pgTable("servers", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),

  organizationId: text("organization_id")
    .references(() => organization.id, { onDelete: "cascade" }),

  /** Managed host owner. Its subscription and provider VM lifecycle stay on the workspace. */
  workspaceId: text("workspace_id"),

  // Read-only provenance from provider discovery; never authority to delete a VM.
  sourceMachine: jsonb("source_machine").$type<{ credentialId: string; provider: VmComputeProvider; region: string; machineId: string }>(),
  oblienCredentialId: text("oblien_credential_id"),
  oblienVmId: text("oblien_vm_id"),

  /** Import connections are never deployment destinations or general host controls. */
  purpose: text("purpose", { enum: ["deployment", "migration_source", "build_only"] }).notNull().default("deployment"),

  /** Human-readable label - defaults to sshHost when not set */
  name: text("name"),

  /**
   * True for the single auto-registered row that IS the OpenShip host (VPS /
   * server-host mode). Deploys to it run on the local host executor, not SSH.
   */
  isLocal: boolean("is_local").notNull().default(false),

  // ── SSH credentials ────────────────────────────────────────────────────────

  sshHost: text("ssh_host"),
  sshPort: integer("ssh_port").default(22),
  sshUser: text("ssh_user").default("root"),
  sshAuthMethod: text("ssh_auth_method"), // "password" | "key"
  sshPassword: text("ssh_password"),
  sshKeyPath: text("ssh_key_path"),
  /**
   * Pasted/uploaded private-key material stored encrypted at rest (enc1:), for
   * when the key does NOT live on the API host — the common case on a remote /
   * VPS instance. Takes precedence over sshKeyPath in buildSshConfig. Write-only:
   * never serialized back to the client (see serializeServer).
   */
  sshPrivateKey: text("ssh_private_key"),
  sshKeyPassphrase: text("ssh_key_passphrase"),
  sshJumpHost: text("ssh_jump_host"),
  /** Transport is structured; arbitrary local ProxyCommand values are not stored. */
  sshTransport: text("ssh_transport", { enum: ["direct", "cloudflare"] }).notNull().default("direct"),
  sshArgs: text("ssh_args"),
  /** Public SSH host key pinned when a restricted SSH connection is first verified. */
  sshHostKey: text("ssh_host_key"),
  /** Identity verified during dedicated mail VM registration or SSH lease renewal. */
  mailInstallerBinding: text("mail_installer_binding"),

  /**
   * Manual GPU mark. NULL = follow the daemon probe (Docker `/info`: an `nvidia` runtime and CDI
   * devices); "yes" = treat as GPU even when the probe sees none (toolkit not registered yet, an older
   * daemon); "no" = never offer this box to GPU services (the card is reserved for the host). The mark
   * wins over the probe in both directions; see `effectiveGpu` in @repo/core.
   */
  gpuOverride: text("gpu_override", { enum: ["yes", "no"] }),

  /**
   * Managed build-cache budget in bytes. NULL = automatic (a share of the Docker filesystem, see
   * `buildCacheKeepBytes` in @repo/adapters). Bounded by `servers_build_cache_budget_check`.
   */
  buildCacheBudgetBytes: bigint("build_cache_budget_bytes", { mode: "number" }),

  // ── Timestamps ─────────────────────────────────────────────────────────────

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  check("servers_purpose_check", sql`${table.purpose} IN ('deployment', 'migration_source', 'build_only')`),
  check("servers_build_only_check", sql`
  ${table.purpose} <> 'build_only' OR (
    ${table.organizationId} IS NOT NULL AND ${table.workspaceId} IS NULL AND NOT ${table.isLocal}
    AND ${table.sourceMachine} IS NULL AND ${table.oblienCredentialId} IS NULL AND ${table.mailInstallerBinding} IS NULL
    AND nullif(btrim(${table.sshHost}), '') IS NOT NULL AND nullif(btrim(${table.sshHostKey}), '') IS NOT NULL
    AND lower(btrim(${table.sshHost}, ' [].')) !~ '^(localhost|.*[.]localhost|127([.]|$)|0[.]0[.]0[.]0$|::1?$|::ffff:127[.])'
    AND ${table.sshPort} IS NOT NULL AND ${table.sshPort} BETWEEN 1 AND 65535
    AND nullif(btrim(${table.sshUser}), '') IS NOT NULL AND ${table.sshTransport} = 'direct'
    AND ${table.sshKeyPath} IS NULL AND ${table.sshJumpHost} IS NULL AND ${table.sshArgs} IS NULL
    AND ${table.sshAuthMethod} IS NOT NULL
    AND ((${table.sshAuthMethod} = 'password' AND nullif(${table.sshPassword}, '') IS NOT NULL AND ${table.sshPrivateKey} IS NULL)
      OR (${table.sshAuthMethod} = 'key' AND nullif(${table.sshPrivateKey}, '') IS NOT NULL AND ${table.sshPassword} IS NULL))
  )
  `),
  check("servers_gpu_override_check", sql`${table.gpuOverride} IS NULL OR ${table.gpuOverride} IN ('yes', 'no')`),
  check("servers_build_cache_budget_check", sql`${table.buildCacheBudgetBytes} IS NULL OR ${table.buildCacheBudgetBytes} BETWEEN 1073741824 AND 70368744177664`),
  check("servers_migration_source_check", sql`
    ${table.purpose} <> 'migration_source' OR (
      ${table.organizationId} IS NOT NULL AND ${table.workspaceId} IS NULL AND NOT ${table.isLocal}
      AND ${table.sshHost} IS NOT NULL AND ${table.sshHostKey} IS NOT NULL
      AND ${table.sshTransport} = 'direct' AND ${table.sshKeyPath} IS NULL
      AND ${table.sshJumpHost} IS NULL AND ${table.sshArgs} IS NULL
      AND ((${table.sshAuthMethod} = 'password' AND ${table.sshPassword} IS NOT NULL)
        OR (${table.sshAuthMethod} = 'key' AND ${table.sshPrivateKey} IS NOT NULL))
    )
  `),
  check("servers_ssh_transport_check", sql`${table.sshTransport} IN ('direct', 'cloudflare')`),
  uniqueIndex("servers_id_org_unique").on(table.id, table.organizationId),
  uniqueIndex("servers_workspace_unique").on(table.workspaceId),
  uniqueIndex("servers_workspace_owner_unique").on(table.id, table.workspaceId, table.organizationId),
  foreignKey({
    name: "servers_workspace_owner_fk",
    columns: [table.workspaceId, table.organizationId],
    foreignColumns: [cloudWorkspace.id, cloudWorkspace.organizationId],
  }).onDelete("restrict"),
  uniqueIndex("servers_oblien_credential").on(table.oblienCredentialId).where(sql`${table.oblienCredentialId} IS NOT NULL`),
  uniqueIndex("servers_oblien_vm").on(table.oblienVmId),
  foreignKey({ name: "servers_oblien_credential_owner_fk",
    columns: [table.organizationId, table.oblienCredentialId],
    foreignColumns: [credential.organizationId, credential.id] }).onDelete("restrict"),
  check("servers_oblien_binding_check", sql`
    (${table.oblienCredentialId} IS NULL AND ${table.oblienVmId} IS NULL) OR
    (${table.oblienCredentialId} IS NOT NULL AND ${table.oblienVmId} IS NOT NULL AND ${table.organizationId} IS NOT NULL
     AND ${table.workspaceId} IS NULL AND ${table.purpose} = 'deployment' AND NOT ${table.isLocal}
     AND ${table.sshHost} IS NULL AND ${table.sshPrivateKey} IS NULL AND ${table.sshPassword} IS NULL
     AND ${table.sshJumpHost} IS NULL AND ${table.sshArgs} IS NULL AND ${table.sshKeyPath} IS NULL AND ${table.sshKeyPassphrase} IS NULL)`),
  check("servers_connection_check", sql`
    ${table.oblienCredentialId} IS NOT NULL OR (${table.workspaceId} IS NULL AND ${table.sshHost} IS NOT NULL)
    OR (${table.workspaceId} IS NOT NULL AND ${table.organizationId} IS NOT NULL
      AND NOT ${table.isLocal} AND ${table.sshHost} IS NULL
      AND ${table.sshPassword} IS NULL AND ${table.sshKeyPath} IS NULL
      AND ${table.sshPrivateKey} IS NULL AND ${table.sshKeyPassphrase} IS NULL
      AND ${table.sshJumpHost} IS NULL AND ${table.sshArgs} IS NULL)
  `),
]);
