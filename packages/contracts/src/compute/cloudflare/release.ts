import { WorkerEventApprovalSchema } from "./events";
import { Type } from "@sinclair/typebox";
import { releaseCredentialId, releaseEntrypoint, siteKinds } from "../release";

export const CloudflareReleaseDestinationSchema = Type.Object(
  {
    credentialId: releaseCredentialId,
    kind: Type.Union(siteKinds),
    events: Type.Optional(WorkerEventApprovalSchema),
    linkedWorker: Type.Optional(
      Type.Object(
        {
          name: Type.String({ pattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$" }),
          version: Type.String({ minLength: 1, maxLength: 128 }),
          secrets: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
              maxItems: 256,
              uniqueItems: true,
            }),
          ),
          fingerprint: Type.String({ pattern: "^[a-f0-9]{64}$" }),
        },
        { additionalProperties: false },
      ),
    ),
    wranglerEnv: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$" })),
    storage: Type.Optional(
      Type.Array(
        Type.Object(
          {
            kind: Type.Union([Type.Literal("D1"), Type.Literal("KV"), Type.Literal("R2")]),
            binding: Type.String({ minLength: 1, maxLength: 256 }),
            createdAt: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            target: Type.String({ minLength: 1, maxLength: 63 }),
            sourceId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            sourceName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 100 },
      ),
    ),
    entrypoint: releaseEntrypoint,
  },
  { additionalProperties: false },
);
