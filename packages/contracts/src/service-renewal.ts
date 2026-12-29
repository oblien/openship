import { Type, type Static } from "@sinclair/typebox";

/** Only present while the provider is continuing a previously paid allowance. */
export const ServiceRenewalGraceSchema = Type.Object({
  phase: Type.Union([Type.Literal("processing"), Type.Literal("retrying")]),
  paidThrough: Type.String(),
  deadline: Type.String(),
});
export type ServiceRenewalGrace = Static<typeof ServiceRenewalGraceSchema>;
