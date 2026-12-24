import { Type } from "@sinclair/typebox";
import { WorkerBundleSchema, workerDomain } from "./cloudflare/workers";
import {
  ComputeDestinationCreate,
  ComputeDestinationSchema,
  vmPowerActionSchema,
  provider,
  id,
  accountRegion,
  size,
  diskGiB,
  estimate,
  sizeOption,
  liveMachine,
  inventorySelection,
  inventoryPage,
  ports,
} from "./schemas";

const destinationRef = { destinationId: id, revision: Type.Integer({ minimum: 1 }) };
const mutation = Type.Object(destinationRef, { additionalProperties: false });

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
  retryComputeDestination: {
    ...ProviderFleetAdmin,
    input: mutation,
    output: ComputeDestinationSchema,
  },
  removeComputeDestination: {
    ...ProviderFleetAdmin,
    input: mutation,
    output: ComputeDestinationSchema,
  },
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
        ...workerDomain,
      },
      { additionalProperties: false },
    ),
    output: ComputeDestinationSchema,
  },
} as const;
