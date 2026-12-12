import { Type, type Static } from "@sinclair/typebox";
import {
  VM_COMPUTE_PROVIDERS,
  VM_PROVISION_STEPS,
  VM_DISK_GIB,
  WORKER_BUNDLE_LIMITS,
  COMPUTE_DESTINATION_STATES,
  COMPUTE_PROVIDER_IDS,
} from "@repo/core";

const provider = Type.Union(COMPUTE_PROVIDER_IDS.map((id) => Type.Literal(id)));
const id = Type.String({ minLength: 1, maxLength: 128 });
const region = Type.String({ minLength: 1, maxLength: 32, pattern: "^[a-z0-9-]+$" });
const cursor = Type.String({ minLength: 1, maxLength: 8192 });
const machineId = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$",
});
const machine = Type.Object(
  {
    id: machineId,
    name: Type.String(),
    region,
    size: Type.Optional(Type.String()),
    sshHost: Type.Optional(Type.String()),
    sshUser: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type DiscoveredMachine = Static<typeof machine>;
const inventorySelection = Type.Object({
  machineId: Type.Optional(machineId),
  cursor: Type.Optional(cursor),
});
const inventoryPage = Type.Object(
  { machines: Type.Array(machine), nextCursor: Type.Optional(cursor) },
  { additionalProperties: false },
);
export type MachineInventorySelection = Static<typeof inventorySelection>;
export type MachineInventoryPage = Static<typeof inventoryPage>;
const size = Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-zA-Z0-9._-]+$" });
const rate = Type.Number({ exclusiveMinimum: 0 });
const sizeOption = Type.Object(
  {
    id: size,
    vcpus: Type.Integer({ minimum: 1 }),
    memoryGiB: Type.Number({ exclusiveMinimum: 0 }),
    hourlyPriceUsd: Type.Optional(rate),
  },
  { additionalProperties: false },
);
export type ComputeMachineSize = Static<typeof sizeOption>;
const accountRegion = { credentialId: id, provider, region };
export const SourceMachineSchema = Type.Object(
  {
    ...accountRegion,
    provider: Type.Union(VM_COMPUTE_PROVIDERS.map((id) => Type.Literal(id))),
    machineId,
  },
  { additionalProperties: false },
);
const diskGiB = Type.Integer(VM_DISK_GIB);
const estimate = Type.Object(
  {
    currency: Type.Literal("USD"),
    computeHourly: rate,
    diskMonthly: rate,
    ipv4Hourly: rate,
  },
  { additionalProperties: false },
);
export type ComputePriceEstimate = Static<typeof estimate>;

export const ComputeDestinationCreate = Type.Object(
  {
    credentialId: id,
    name: Type.String({ minLength: 1, maxLength: 80 }),
    requestId: Type.String({ pattern: "^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$" }),
    region,
    size,
    diskGiB,
  },
  { additionalProperties: false },
);
const ports = Type.Array(
  Type.Object(
    {
      protocol: Type.Union([Type.Literal("tcp"), Type.Literal("udp")]),
      port: Type.Integer({ minimum: 1, maximum: 65535 }),
      source: Type.String({ pattern: "^[0-9.]+/[0-9]{1,2}$", maxLength: 18 }),
    },
    { additionalProperties: false },
  ),
  { maxItems: 25 },
);
export const ComputeDestinationSchema = Type.Object({
  id,
  name: Type.String(),
  provider,
  credentialId: Type.Union([id, Type.Null()]),
  region: Type.String(),
  size: Type.String(),
  diskGiB: Type.Integer(),
  ports,
  revision: Type.Integer(),
  canPublish: Type.Boolean(),
  canRemove: Type.Optional(Type.Boolean()),
  provisionStep: Type.Optional(Type.Union(VM_PROVISION_STEPS.map((value) => Type.Literal(value)))),
  providerConsoleUrl: Type.Optional(Type.String()),
  nextCheckAt: Type.Optional(Type.String()),
  updatedAt: Type.Optional(Type.String()),
  url: Type.Union([Type.String(), Type.Null()]),
  domains: Type.Array(Type.String()),
  state: Type.Union(COMPUTE_DESTINATION_STATES.map((value) => Type.Literal(value))),
  deleting: Type.Optional(Type.Boolean()),
  registeredServerId: Type.Optional(id),
  serverId: Type.Union([Type.String(), Type.Null()]),
  error: Type.Union([Type.String(), Type.Null()]),
});
export type ComputeDestinationCreateInput = Static<typeof ComputeDestinationCreate>;
export type ComputeDestinationSummary = Static<typeof ComputeDestinationSchema>;

const liveMachine = Type.Object(
  {
    id: Type.String(),
    size: Type.Optional(Type.String()),
    state: Type.Optional(Type.String()),
    consoleUrl: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type ManagedMachine = Static<typeof liveMachine>;

const destinationRef = { destinationId: id, revision: Type.Integer({ minimum: 1 }) };
const mutation = Type.Object(destinationRef, { additionalProperties: false });
export const WorkerAssetSchema = Type.Object(
  {
    path: Type.String({ minLength: 2, maxLength: 512 }),
    base64: Type.String({ maxLength: 4 * Math.ceil(WORKER_BUNDLE_LIMITS.bytes / 3) }),
    contentType: Type.String({ maxLength: 100 }),
  },
  { additionalProperties: false },
);
export const WorkerBundleSchema = Type.Object(
  {
    module: Type.Optional(Type.String({ maxLength: WORKER_BUNDLE_LIMITS.bytes })),
    assets: Type.Array(WorkerAssetSchema, { maxItems: WORKER_BUNDLE_LIMITS.files }),
  },
  { additionalProperties: false },
);
export type WorkerBundle = Static<typeof WorkerBundleSchema>;
export const vmPowerActionSchema = Type.Union([Type.Literal("start"), Type.Literal("stop")]);

/** A provider VM or destination ID never substitutes for a grant on the server fleet. */
export const ProviderFleetAdmin = { action: "admin", scope: "all" } as const;

export const ComputeDestinationOperations = {
  estimateComputeDestination: {
    ...ProviderFleetAdmin,
    input: Type.Object({ ...accountRegion, size, diskGiB }, { additionalProperties: false }),
    output: estimate,
  },
  listComputeSizes: {
    ...ProviderFleetAdmin,
    input: Type.Object(accountRegion, { additionalProperties: false }),
    output: Type.Array(sizeOption),
  },
  getComputeMachine: {
    ...ProviderFleetAdmin,
    input: Type.Object({ destinationId: id }, { additionalProperties: false }),
    output: Type.Object(
      { machine: Type.Union([liveMachine, Type.Null()]) },
      { additionalProperties: false },
    ),
  },
  listComputeMachines: {
    ...ProviderFleetAdmin,
    input: Type.Object(
      { ...accountRegion, ...inventorySelection.properties },
      { additionalProperties: false },
    ),
    output: inventoryPage,
  },
  listComputeDestinations: {
    ...ProviderFleetAdmin,
    optionalInput: true,
    input: Type.Object(
      {
        history: Type.Optional(Type.Literal("include")),
        provider: Type.Optional(provider),
        credentialId: Type.Optional(id),
      },
      { additionalProperties: false },
    ),
    output: Type.Array(ComputeDestinationSchema),
  },
  createComputeDestination: {
    ...ProviderFleetAdmin,
    input: ComputeDestinationCreate,
    output: ComputeDestinationSchema,
  },
  setComputePower: {
    ...ProviderFleetAdmin,
    input: Type.Object(
      { ...destinationRef, power: vmPowerActionSchema },
      { additionalProperties: false },
    ),
    output: ComputeDestinationSchema,
  },
  resizeComputeDestination: {
    ...ProviderFleetAdmin,
    input: Type.Object(
      {
        ...destinationRef,
        size,
        ports: Type.Optional(ports),
        refreshManagementIp: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    output: ComputeDestinationSchema,
  },
  retryComputeDestination: { ...ProviderFleetAdmin, input: mutation, output: ComputeDestinationSchema },
  removeComputeDestination: { ...ProviderFleetAdmin, input: mutation, output: ComputeDestinationSchema },
  publishComputeWorker: {
    ...ProviderFleetAdmin,
    input: Type.Object(
      { ...destinationRef, bundle: WorkerBundleSchema },
      { additionalProperties: false },
    ),
    output: ComputeDestinationSchema,
  },
  setComputeWorkerDomain: {
    ...ProviderFleetAdmin,
    input: Type.Object(
      {
        ...destinationRef,
        hostname: Type.String({ maxLength: 253, minLength: 3 }),
        zoneId: Type.String({ pattern: "^[a-f0-9]{32}$" }),
        enabled: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    output: ComputeDestinationSchema,
  },
} as const;

// Paths are relative to the system API. HTTP, the SDK and the dashboard share these endpoints.
export const ComputeDestinationPaths = {
  estimateComputeDestination: "/compute-destinations/estimate",
  listComputeSizes: "/compute-destinations/sizes",
  getComputeMachine: "/compute-destinations/machine",
  listComputeMachines: "/compute-destinations/machines",
  listComputeDestinations: "/compute-destinations",
  createComputeDestination: "/compute-destinations",
  setComputePower: "/compute-destinations/power",
  resizeComputeDestination: "/compute-destinations/resize",
  retryComputeDestination: "/compute-destinations/retry",
  removeComputeDestination: "/compute-destinations/remove",
  publishComputeWorker: "/compute-destinations/worker/publish",
  setComputeWorkerDomain: "/compute-destinations/worker/domain",
} as const satisfies Record<keyof typeof ComputeDestinationOperations, string>;
