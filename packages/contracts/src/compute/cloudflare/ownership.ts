import { LINKABLE_WORKER_NAME } from "@repo/core";
import { Type } from "@sinclair/typebox";

export const WorkerLinkName = Type.String({ pattern: LINKABLE_WORKER_NAME.source });

export const WorkerOwnership = Type.Optional(
  Type.Union([Type.Literal("git"), Type.Literal("import"), Type.Literal("conflict")]),
);
