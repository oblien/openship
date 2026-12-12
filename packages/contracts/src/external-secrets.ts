import { Type, type Static } from "@sinclair/typebox";
import { EnvironmentScopeSchema } from "./environment-scope";

const name = Type.String({ minLength: 1, maxLength: 256 });
const scope = {
  environment: EnvironmentScopeSchema,
  serviceId: Type.Optional(name),
};
export const ExternalSecretRefSchema = Type.Object(
  {
    connectionId: name,
    path: Type.String({ maxLength: 512 }),
    field: name,
  },
  { additionalProperties: false },
);
const scopeSchema = Type.Object(scope, { additionalProperties: false });
const input = Type.Object(
  {
    ...scope,
    key: Type.String({ maxLength: 256, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
    previousId: Type.Union([name, Type.Null()]),
    reference: Type.Union([ExternalSecretRefSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
const result = Type.Object({
  stores: Type.Array(Type.Object({ id: name, name: Type.String(), provider: name })),
});
export const ExternalSecretSchemas = {
  externalSecretOptions: { action: "read", input: scopeSchema, output: result },
  linkExternalSecret: {
    action: "write",
    input,
    output: Type.Object({ success: Type.Literal(true) }),
  },
} as const;
export type ExternalSecretScope = Static<typeof scopeSchema>;
export type LinkExternalSecret = Static<typeof input>;
export type ExternalSecretOptions = Static<typeof result>;
