import { Type } from "@sinclair/typebox";
import { releaseCredentialId, releaseEntrypoint, siteKinds } from "../release";

export const CloudflareReleaseDestinationSchema = Type.Object(
  {
    credentialId: releaseCredentialId,
    kind: Type.Union(siteKinds),
    entrypoint: releaseEntrypoint,
  },
  { additionalProperties: false },
);
