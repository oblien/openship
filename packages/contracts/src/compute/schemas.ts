import { Type, type Static } from "@sinclair/typebox";
import {
  VM_COMPUTE_PROVIDERS,
  VM_PROVISION_STEPS,
  VM_DISK_GIB,
  VM_POWER_ACTIONS,
  COMPUTE_DESTINATION_STATES,
  COMPUTE_PROVIDER_IDS,
} from "@repo/core";

export const provider = Type.Union(COMPUTE_PROVIDER_IDS.map((id) => Type.Literal(id)));
export const id = Type.String({ minLength: 1, maxLength: 128 });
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
export const inventorySelection = Type.Object({
  machineId: Type.Optional(machineId),
  cursor: Type.Optional(cursor),
});
export const inventoryPage = Type.Object(
  { machines: Type.Array(machine), nextCursor: Type.Optional(cursor) },
  { additionalProperties: false },
);
export type MachineInventorySelection = Static<typeof inventorySelection>;
export type MachineInventoryPage = Static<typeof inventoryPage>;
export const size = Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-zA-Z0-9._-]+$" });
const rate = Type.Number({ exclusiveMinimum: 0 });
export const sizeOption = Type.Object(
  {
    id: size,
    vcpus: Type.Integer({ minimum: 1 }),
    memoryGiB: Type.Number({ exclusiveMinimum: 0 }),
    hourlyPriceUsd: Type.Optional(rate),
  },
  { additionalProperties: false },
);
export type ComputeMachineSize = Static<typeof sizeOption>;
export const accountRegion = { credentialId: id, provider, region };
export const SourceMachineSchema = Type.Object(
  {
    ...accountRegion,
    provider: Type.Union(VM_COMPUTE_PROVIDERS.map((id) => Type.Literal(id))),
    machineId,
  },
  { additionalProperties: false },
);
export const diskGiB = Type.Integer(VM_DISK_GIB);
export const estimate = Type.Object(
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
export const ports = Type.Array(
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

export const liveMachine = Type.Object(
  {
    id: Type.String(),
    size: Type.Optional(Type.String()),
    state: Type.Optional(Type.String()),
    consoleUrl: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type ManagedMachine = Static<typeof liveMachine>;

export const vmPowerActionSchema = Type.Union(
  VM_POWER_ACTIONS.map((action) => Type.Literal(action)),
);
