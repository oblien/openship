import { Type, type Static } from "@sinclair/typebox";
import { HOSTING_KINDS, CLOUD_ACCOUNT_PROVIDER_IDS } from "@repo/core";
import {
  ComputeDestinationOperations,
  ProviderFleetAdmin,
  ComputeDestinationSchema,
  vmPowerActionSchema,
} from "./compute-destinations";
import type { ScopedOperations } from "./resource-operations";

export const providerBinding = {
  provider: Type.Union(CLOUD_ACCOUNT_PROVIDER_IDS.map((id) => Type.Literal(id))),
  credentialId: Type.String(),
};
export const PROVIDER_ATTACHED_SERVERS_PATH = "/provider-resources/attached-servers";

export const PROVIDER_RESOURCES_PATH = "/provider-resources";
const resourceIdentity = { ...providerBinding, id: Type.String(), name: Type.String() };
const providerResource = Type.Union([
  Type.Object({
    ...resourceIdentity,
    kind: Type.Literal("compute"),
    provider: ComputeDestinationSchema.properties.provider,
    state: ComputeDestinationSchema.properties.state,
    region: Type.String(),
    error: ComputeDestinationSchema.properties.error,
  }),
  Type.Object({ ...resourceIdentity, kind: Type.Literal("server") }),
  Type.Object({ ...resourceIdentity, kind: Type.Literal("backup"), bucket: Type.String(), region: Type.String() }),
  Type.Object({ ...resourceIdentity, kind: Type.Literal("authorized-vm") }),
  Type.Object({
    ...resourceIdentity,
    kind: Type.Literal("project"),
    hosting: Type.Union([...HOSTING_KINDS, "compose" as const].map((kind) => Type.Literal(kind))),
    region: Type.String(),
  }),
]);
export type ProviderResource = Static<typeof providerResource>;

export const ConnectedVmPaths = {
  getConnectedVmPower: "/provider-resources/vm/power-state",
  setConnectedVmPower: "/provider-resources/vm/power",
} as const;
const vmRef = {
  credentialId: Type.String({ minLength: 1, maxLength: 128 }),
  vmId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }),
};
const vmState = Type.Object(
  { state: Type.String(), actions: Type.Array(vmPowerActionSchema) },
  { additionalProperties: false },
);
export const RELEASE_PRICING_PATH = "/provider-resources/release-pricing";
const price = Type.Union([Type.Number({ minimum: 0 }), Type.Null()]);
const releasePricing = Type.Object({
  currency: Type.Literal("USD"),
  machines: Type.Array(Type.Object({ id: Type.String(), perMinute: price })),
  monthly: Type.Array(Type.Object({
    label: Type.String(), quantity: Type.Number({ minimum: 0 }), unit: Type.String(), rate: price,
    // Low- and high-usage scenarios in the same billing units as quantity.
    quantityRange: Type.Optional(Type.Object({
      min: Type.Number({ minimum: 0 }), max: Type.Number({ minimum: 0 }),
    })),
    // Variable meters quote this many billing units per million incoming requests.
    // Other quantities describe a full month, independent of request volume.
    perMillionRequests: Type.Optional(Type.Boolean()),
    requiresPageCache: Type.Optional(Type.Boolean()),
  })),
  rangeExplanation: Type.Optional(Type.String()),
  assumptions: Type.String(),
  billingNotes: Type.String(),
  sources: Type.Array(Type.Object({ name: Type.String(), url: Type.String() })),
});
export type ReleasePricing = Static<typeof releasePricing>;
export const ProviderOperationSchemas = {
  releasePricing: {
    action: "read",
    scope: "list",
    input: Type.Object({
      provider: providerBinding.provider,
      kind: Type.Union(HOSTING_KINDS.map((kind) => Type.Literal(kind))),
      region: Type.String({ maxLength: 64, pattern: "^[a-z0-9][a-z0-9-]*$" }),
    }, { additionalProperties: false }),
    output: releasePricing,
  },
  ...ComputeDestinationOperations,
  listProviderResources: {
    action: "read",
    input: Type.Object(
      {
        provider: providerBinding.provider,
        credentialId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      },
      { additionalProperties: false },
    ),
    output: Type.Array(providerResource),
  },
  getConnectedVmPower: {
    ...ProviderFleetAdmin,
    input: Type.Object(vmRef, { additionalProperties: false }),
    output: vmState,
  },
  setConnectedVmPower: {
    ...ProviderFleetAdmin,
    input: Type.Object({ ...vmRef, power: vmPowerActionSchema }, { additionalProperties: false }),
    output: vmState,
  },
  listProviderAttachments: {
    action: "read",
    scope: "list",
    optionalInput: true,
    input: Type.Object(
      {
        provider: Type.Optional(providerBinding.provider),
        credentialId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      },
      { additionalProperties: false },
    ),
    output: Type.Array(
      Type.Object(
        { id: Type.String(), name: Type.String(), ...providerBinding },
        { additionalProperties: false },
      ),
    ),
  },
} as const;

export type ProviderOperations = ScopedOperations<typeof ProviderOperationSchemas>;
