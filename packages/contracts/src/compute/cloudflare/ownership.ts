import { Type } from "@sinclair/typebox";

export const WorkerOwnership = Type.Optional(
  Type.Union([Type.Literal("git"), Type.Literal("import"), Type.Literal("conflict")]),
);
