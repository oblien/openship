import { Type } from "@sinclair/typebox";
import { HOSTING_KINDS } from "@repo/core";

export const releaseCredentialId = Type.String({ minLength: 1, maxLength: 200 });
export const releaseEntrypoint = Type.Optional(Type.String({ minLength: 1, maxLength: 300 }));
export const siteKinds = HOSTING_KINDS.map((kind) => Type.Literal(kind));
