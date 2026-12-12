import { Type, type Static } from "@sinclair/typebox";
import { WORKER_BUNDLE_LIMITS } from "@repo/core";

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

export const workerDomain = {
  hostname: Type.String({ maxLength: 253, minLength: 3 }),
  zoneId: Type.String({ pattern: "^[a-f0-9]{32}$" }),
  enabled: Type.Boolean(),
};
