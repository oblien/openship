import { Type } from "@sinclair/typebox";
import { AWS_BUILD_MACHINES, AWS_COMPOSE_TARGETS } from "@repo/core";
import { releaseCredentialId, releaseEntrypoint, siteKinds } from "../release";

export const AwsBuildSizeSchema = Type.Union(
  AWS_BUILD_MACHINES.map((machine) => Type.Literal(machine.size)),
);
const AwsComposeOverrideSchema = Type.Object(
  {
    target: Type.Union(AWS_COMPOSE_TARGETS.map((k) => Type.Literal(k))),
    cpu: Type.Optional(Type.Integer()),
    memory: Type.Optional(Type.Integer()),
    replicas: Type.Optional(Type.Integer()),
    storageGiB: Type.Optional(Type.Integer()),
    databaseMode: Type.Optional(Type.Union([Type.Literal("rds"), Type.Literal("aurora")])),
    efs: Type.Optional(Type.Boolean()),
    port: Type.Optional(Type.Integer()),
    path: Type.Optional(Type.String({ maxLength: 128 })),
    hostnames: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 100 }),
    ),
    healthPath: Type.Optional(Type.String({ maxLength: 128 })),
    schedule: Type.Optional(Type.String({ maxLength: 256 })),
    endpoint: Type.Optional(Type.String({ maxLength: 253 })),
  },
  { additionalProperties: false },
);
export const AwsReleaseDestinationSchema = Type.Object(
  {
    credentialId: releaseCredentialId,
    region: Type.String({ pattern: "^[a-z]{2}-[a-z]+(-[a-z]+)?-[0-9]+$" }),
    kind: Type.Union([...siteKinds, Type.Literal("compose")]),
    compose: Type.Optional(
      Type.Object(
        {
          confirmed: Type.Boolean(),
          services: Type.Record(Type.String(), AwsComposeOverrideSchema, {
            minProperties: 1,
            maxProperties: 32,
          }),
        },
        { additionalProperties: false },
      ),
    ),
    entrypoint: releaseEntrypoint,
    buildSize: Type.Optional(AwsBuildSizeSchema),
    buildCache: Type.Optional(Type.Boolean()),
    pageCache: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
