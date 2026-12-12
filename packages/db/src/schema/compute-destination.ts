import {
  pgTable,
  text,
  timestamp,
  jsonb,
  integer,
  uniqueIndex,
  index,
  foreignKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  ComputeAction,
  VmProvisionStep,
  ComputeDestinationState,
  ComputeProvider,
  ComputeSpec,
} from "@repo/core";
import { credential } from "./credential";
import { organization } from "./organization";
import { servers } from "./servers";

/** Desired state is durable before any paid API call. A single operation owns a destination at a time. */
export const computeDestination = pgTable(
  "compute_destination",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    credentialId: text("credential_id"),
    provider: text("provider").$type<ComputeProvider>().notNull(),
    account: text("account"),
    name: text("name"),
    requestId: text("request_id").notNull(),
    requestHash: text("request_hash").notNull(),
    spec: jsonb("spec").$type<ComputeSpec>(),
    state: text("state").$type<ComputeDestinationState>().notNull(),
    provisionStep: text("provision_step").$type<VmProvisionStep>(),
    action: text("action").$type<ComputeAction>().notNull(),
    revision: integer("revision").default(1).notNull(),
    serverId: text("server_id"),
    // Historical identities survive removal of the deploy target and its credential.
    sourceCredentialId: text("source_credential_id"),
    registeredServerId: text("registered_server_id"),
    resourceId: text("resource_id"),
    publicKey: text("public_key"),
    payloadEnc: text("payload_enc"),
    url: text("url"),
    domains: jsonb("domains").$type<string[]>().notNull().default([]),
    privateKeyEnc: text("private_key_enc"),
    attempts: integer("attempts").notNull().default(0),
    retryAt: timestamp("retry_at").notNull().defaultNow(),
    error: text("error"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("compute_org_request").on(table.organizationId, table.requestId),
    uniqueIndex("compute_bound_host").on(table.serverId),
    uniqueIndex("compute_external_resource").on(table.provider, table.account, table.resourceId),
    index("compute_destination_recovery").on(table.state, table.retryAt),
    foreignKey({
      name: "compute_host_owner",
      columns: [table.serverId, table.organizationId],
      foreignColumns: [servers.id, servers.organizationId],
    }).onDelete("restrict"),
    foreignKey({
      name: "compute_credential_owner",
      columns: [table.organizationId, table.credentialId],
      foreignColumns: [credential.organizationId, credential.id],
    }).onDelete("restrict"),
    check(
      "compute_live_credential",
      sql`${table.state} = 'deleted' OR ${table.credentialId} IS NOT NULL`,
    ),
    check("compute_config_lifecycle", sql`(
      ${table.state} = 'deleted' AND ${table.spec} IS NULL AND ${table.account} IS NULL
      AND ${table.resourceId} IS NULL AND ${table.name} IS NULL
    ) OR (
      ${table.state} <> 'deleted' AND ${table.spec} IS NOT NULL AND ${table.account} IS NOT NULL AND ${table.name} IS NOT NULL
    )`),
    check("compute_provider_check", sql`${table.provider} IN ('aws','azure','cloudflare','gcp')`),
    check(
      "compute_state_check",
      sql`${table.state} IN ('creating','ready','starting','stopping','resizing','publishing','routing','deleting','deleted','failed')`,
    ),
    check(
      "compute_action_check",
      sql`${table.action} IN ('create','start','stop','resize','publish','route','delete')`,
    ),
  ],
);
