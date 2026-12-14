import { WorkerLinkName, WorkerOwnership } from "./compute/cloudflare/ownership";
import { WorkerPlanSchema } from "./sources";
import { Type, type Static } from "@sinclair/typebox";
import { CREDENTIAL_CAPABILITIES, CREDENTIAL_MASK, CONNECTION_OAUTH_PROVIDERS } from "@repo/core";
import { CreateCredentialBody, UpdateCredentialBody } from "./credential-inputs";
import type {
  ResourceOperationSchema,
  ResourceOperations,
  ScopedOperations,
} from "./resource-operations";

const nullableString = Type.Union([Type.String(), Type.Null()]);
export const CredentialSchema = Type.Object(
  {
    id: Type.String(),
    provider: Type.String(),
    providerLabel: Type.String(),
    name: Type.String(),
    selector: nullableString,
    publicFields: Type.Record(Type.String(), Type.String()),
    secretsMasked: Type.Record(Type.String(), Type.Literal(CREDENTIAL_MASK)),
    status: Type.String(),
    lastVerifiedAt: nullableString,
    lastError: nullableString,
    createdAt: Type.String(),
    updatedAt: Type.String(),
  },
  { additionalProperties: false },
);
export type PublicCredential = Static<typeof CredentialSchema>;
const credentialCapability = Type.Union(CREDENTIAL_CAPABILITIES.map((value) => Type.Literal(value)));
export const CredentialProviderSchema = Type.Object({
  id: Type.String(),
  label: Type.String(),
  icon: Type.String(),
  summary: Type.String(),
  integration: Type.Optional(Type.Object({
    id: Type.String(),
    section: Type.Union([Type.Literal("cloud"), Type.Literal("other")]),
    label: Type.Optional(Type.String()),
  })),
  capability: credentialCapability,
  optionalCapabilities: Type.Optional(Type.Array(Type.Object({
    capability: credentialCapability,
    field: Type.String(),
    value: Type.String(),
  }))),
  awsTrust: Type.Optional(Type.Object({ externalId: Type.String(), principalArn: Type.Optional(Type.String()) })),
  authorization: Type.Optional(
    Type.Object({
      available: Type.Boolean(),
      desktopAvailable: Type.Optional(Type.Boolean()),
      workerAccess: Type.Optional(
        Type.Union([Type.Literal("read"), Type.Literal("deploy"), Type.Literal("off")]),
      ),
      hostCli: Type.Optional(Type.Boolean()),
    }),
  ),
  selector: Type.Union([
    Type.Null(),
    Type.Object({
      label: Type.String(),
      required: Type.Boolean(),
      placeholder: Type.Optional(Type.String()),
      help: Type.Optional(Type.String()),
    }),
  ]),
  fields: Type.Array(
    Type.Object({
      key: Type.String(),
      label: Type.String(),
      permission: Type.Optional(Type.Boolean()),
      fullAccessValue: Type.Optional(Type.String()),
      type: Type.Union([Type.Literal("text"), Type.Literal("secret"), Type.Literal("select")]),
      inputType: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("password")])),
      required: Type.Optional(Type.Boolean()),
      placeholder: Type.Optional(Type.String()),
      help: Type.Optional(Type.String()),
      options: Type.Optional(
        Type.Array(Type.Object({ value: Type.String(), label: Type.String() })),
      ),
    }),
  ),
});
export const CredentialCollectionSchemas = {
  listProviders: { action: "read", output: Type.Array(CredentialProviderSchema) },
  list: { action: "read", output: Type.Array(CredentialSchema) },
  create: { action: "admin", input: CreateCredentialBody, output: CredentialSchema },
  authorize: {
    action: "admin",
    input: Type.Object(
      {
        provider: Type.Union(CONNECTION_OAUTH_PROVIDERS.map((id) => Type.Literal(id))),
        setup: Type.Optional(Type.Literal("new")),
        dnsAccess: Type.Optional(Type.Literal("manage")),
        workerAccess: Type.Optional(Type.Union([Type.Literal("read"), Type.Literal("deploy")])),
        desktop: Type.Optional(Type.Boolean()),
        name: Type.String({ minLength: 1, maxLength: 100 }),
      },
      { additionalProperties: false },
    ),
    output: Type.Object({ url: Type.String(), state: Type.String() }),
  },
  connectCli: {
    action: "admin",
    input: Type.Object(
      {
        provider: Type.Literal("gitlab"),
        name: Type.String({ minLength: 1, maxLength: 100 }),
      },
      { additionalProperties: false },
    ),
    output: CredentialSchema,
  },
  completeAuthorization: {
    action: "admin",
    input: Type.Object(
      {
        state: Type.String({ minLength: 32, maxLength: 128 }),
        code: Type.String({ minLength: 1, maxLength: 4096 }),
      },
      { additionalProperties: false },
    ),
    output: CredentialSchema,
  },
} as const satisfies Record<string, ResourceOperationSchema>;
export type ConnectionAuthorizationInput = Static<typeof CredentialCollectionSchemas.authorize.input>;
export type CompleteConnectionAuthorizationInput = Static<typeof CredentialCollectionSchemas.completeAuthorization.input>;

/** Explicit attestation that the admin revoked the OAuth grant in Cloudflare. */
export const CLOUDFLARE_REVOCATION_CONFIRMED = "confirmed" as const;
const storageKind = Type.Union([
  Type.Literal("D1"),
  Type.Literal("KV"),
  Type.Literal("R2"),
  Type.Literal("Queue"),
]);
export const WorkerStorageInput = Type.Union([
  Type.Object({ action: Type.Literal("list"), kind: storageKind }, { additionalProperties: false }),
  Type.Object(
    {
      action: Type.Literal("create"),
      kind: storageKind,
      name: Type.String({ minLength: 1, maxLength: 63, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" }),
    },
    { additionalProperties: false },
  ),
]);
export type WorkerStorageRequest = Static<typeof WorkerStorageInput>;
export const WorkerStorageItem = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    createdAt: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type WorkerStorageOption = Static<typeof WorkerStorageItem>;

const WorkerPreviewInput = Type.Object(
  {
    buildEnv: Type.Optional(
      Type.Record(
        Type.String({ pattern: "^[a-zA-Z_][a-zA-Z0-9_]*$" }),
        Type.String({ maxLength: 65536 }),
        { maxProperties: 256, additionalProperties: false },
      ),
    ),
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    owner: Type.String({ minLength: 1, maxLength: 256 }),
    repo: Type.String({ minLength: 1, maxLength: 256 }),
    branch: Type.String({ minLength: 1, maxLength: 256 }),
    mode: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$" })),
    root: Type.String({ maxLength: 1024 }),
    install: Type.String({ maxLength: 4096 }),
    build: Type.String({ maxLength: 4096 }),
  },
  { additionalProperties: false },
);
export type WorkerPreviewRequest = Static<typeof WorkerPreviewInput>;

const WorkerReviewInput = Type.Object(
  {
    projectId: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    name: WorkerLinkName,
  },
  { additionalProperties: false },
);
const WorkerReviewOutput = Type.Object({
  name: Type.String(),
  version: Type.String(),
  fingerprint: Type.String(),
  customDomains: Type.Array(
    Type.Object({
      hostname: Type.String(),
      enabled: Type.Optional(Type.Boolean()),
      previews: Type.Optional(Type.Boolean()),
    }),
  ),
  domains: Type.Array(Type.String()),
  schedules: Type.Array(Type.String()),
  queues: Type.Array(Type.String()),
  bindings: Type.Array(
    Type.Object({ name: Type.String(), type: Type.String(), target: Type.Optional(Type.String()) }),
  ),
  blocked: Type.Array(Type.String()),
  workersDev: Type.Boolean(),
  previews: Type.Boolean(),
});
export type WorkerReviewRequest = Static<typeof WorkerReviewInput>;
export type ExistingWorkerReview = Static<typeof WorkerReviewOutput>;

const InventoryInput = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("Account"),
      Type.Literal("Worker"),
      Type.Literal("D1"),
      Type.Literal("KV"),
      Type.Literal("R2"),
      Type.Literal("Queue"),
      Type.Literal("DurableObject"),
      Type.Literal("Hyperdrive"),
      Type.Literal("Vectorize"),
      Type.Literal("Workflow"),
      Type.Literal("Domain"),
      Type.Literal("Zone"),
    ]),
  },
  { additionalProperties: false },
);
const InventoryOutput = Type.Object({
  items: Type.Array(
    Type.Object(
      {
        id: Type.String(),
        name: Type.String(),
        worker: Type.Optional(Type.String()),
        createdAt: Type.Optional(Type.String()),
        managed: Type.Optional(Type.Boolean()),
        ownership: WorkerOwnership,
      },
      { additionalProperties: false },
    ),
  ),
});
export type CloudflareInventoryRequest = Static<typeof InventoryInput>;
export type CloudflareInventory = Static<typeof InventoryOutput>;

export const CredentialResourceSchemas = {
  workerReview: { action: "admin", input: WorkerReviewInput, output: WorkerReviewOutput },
  cloudflareInventory: { action: "admin", input: InventoryInput, output: InventoryOutput },
  workerPreview: { action: "admin", input: WorkerPreviewInput, output: WorkerPlanSchema },
  workerStorage: {
    action: "admin",
    input: WorkerStorageInput,
    output: Type.Array(WorkerStorageItem),
  },
  get: { action: "read", output: CredentialSchema },
  update: { action: "admin", input: UpdateCredentialBody, output: CredentialSchema },
  remove: {
    action: "admin",
    optionalInput: true,
    input: Type.Object(
      { revokedInCloudflare: Type.Optional(Type.Literal(CLOUDFLARE_REVOCATION_CONFIRMED)) },
      { additionalProperties: false },
    ),
    output: Type.Object({ success: Type.Literal(true) }),
  },
  verify: { action: "admin", output: CredentialSchema },
} as const satisfies Record<string, ResourceOperationSchema>;
export interface CredentialOperations
  extends
    ScopedOperations<typeof CredentialCollectionSchemas>,
    ResourceOperations<typeof CredentialResourceSchemas> {}
