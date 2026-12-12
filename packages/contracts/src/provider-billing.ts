import { Type, type Static } from "@sinclair/typebox";

const month = Type.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])$" });
const charge = Type.Object({ amount: Type.String(), currency: Type.String() });
const access = Type.Union([
  Type.Literal("available"),
  Type.Literal("portal"),
  Type.Literal("permission"),
  Type.Literal("unavailable"),
]);
const report = Type.Object({
  credentialId: Type.Optional(Type.String()),
  previousCostsAt: Type.Optional(Type.String()),
  previousInvoicesAt: Type.Optional(Type.String()),
  previousUsageAt: Type.Optional(Type.String()),
  costAccess: Type.Optional(access),
  usageAccess: Type.Optional(access),
  daily: Type.Optional(Type.Array(Type.Object({ date: Type.String(), amount: charge }))),
  services: Type.Optional(Type.Array(Type.Object({ name: Type.String(), amount: charge }))),
  usage: Type.Optional(
    Type.Array(Type.Object({ name: Type.String(), value: Type.String(), unit: Type.String() })),
  ),
  scope: Type.String(),
  provider: Type.Union([
    Type.Literal("aws"),
    Type.Literal("azure"),
    Type.Literal("cloudflare"),
    Type.Literal("digitalocean"),
  ]),
  accountName: Type.String(),
  month,
  importedAt: Type.String(),
  charges: Type.Array(charge),
  provisional: Type.Boolean(),
  invoices: Type.Array(
    Type.Object({
      id: Type.String(),
      issued: Type.Optional(Type.String()),
      total: Type.Optional(charge),
    }),
  ),
  activity: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        date: Type.String(),
        kind: Type.String(),
        amount: charge,
        invoiceId: Type.Optional(Type.String()),
      }),
    ),
  ),
  invoiceAccess: access,
});
export type ProviderBillingReport = Static<typeof report>;
export const ProviderBillingOperations = {
  listProviderBilling: {
    action: "read",
    input: Type.Object(
      { month, scopes: Type.Optional(Type.Literal("all")) },
      { additionalProperties: false },
    ),
    output: Type.Array(report),
  },
  importProviderBilling: {
    action: "admin",
    input: Type.Object(
      { credentialId: Type.String({ minLength: 1, maxLength: 128 }), month },
      { additionalProperties: false },
    ),
    output: report,
  },
} as const;
export const ProviderBillingPaths = {
  listProviderBilling: "/provider-reports",
  importProviderBilling: "/provider-reports/import",
} as const;
