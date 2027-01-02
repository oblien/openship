import { Type, type Static } from "@sinclair/typebox";
import type { ResourceOperationSchema } from "./resource-operations";

export const ProjectTransferResultSchema = Type.Object({
  ok: Type.Boolean(), projectId: Type.String(), imported: Type.Record(Type.String(), Type.Number()),
  workspaceId: Type.Optional(Type.Null()), code: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()), warning: Type.Optional(Type.String()),
});

/** Move a project and all of its environments to another workspace on this instance. */
export const ProjectWorkspaceMoveInputSchema = Type.Object({
  targetOrganizationId: Type.String({ minLength: 1, maxLength: 200 }),
  /** Source server id -> destination server id, when the host is registered more than once. */
  serverMappings: Type.Optional(Type.Record(
    Type.String({ minLength: 1, maxLength: 200 }),
    Type.String({ minLength: 1, maxLength: 200 }),
    { maxProperties: 50 },
  )),
}, { additionalProperties: false });

const WorkspaceMoveBlockerSchema = Type.Object({ code: Type.String(), message: Type.String() });

export const ProjectWorkspaceMovePlanSchema = Type.Object({
  ok: Type.Boolean(),
  groupId: Type.String(),
  name: Type.String(),
  sourceOrganizationId: Type.String(),
  targetOrganizationId: Type.String(),
  environments: Type.Array(Type.Object({ id: Type.String(), name: Type.String(), environmentName: Type.String() })),
  servers: Type.Array(Type.Object({
    sourceId: Type.String(),
    name: Type.String(),
    host: Type.Union([Type.String(), Type.Null()]),
    targetId: Type.Union([Type.String(), Type.Null()]),
    candidates: Type.Array(Type.Object({ id: Type.String(), name: Type.String(), host: Type.Union([Type.String(), Type.Null()]) })),
  })),
  blockers: Type.Array(WorkspaceMoveBlockerSchema),
  warnings: Type.Array(Type.String()),
});

export const ProjectWorkspaceMoveResultSchema = Type.Object({
  ok: Type.Literal(true),
  groupId: Type.String(),
  organizationId: Type.String(),
  projectIds: Type.Array(Type.String()),
  moved: Type.Record(Type.String(), Type.Number()),
  warnings: Type.Array(Type.String()),
});

export const ProjectTransferSchemas = {
  transferToCloud: { action: "admin", output: ProjectTransferResultSchema },
  transferToSelfHosted: { action: "admin", output: ProjectTransferResultSchema },
  previewWorkspaceMove: { action: "admin", input: ProjectWorkspaceMoveInputSchema, output: ProjectWorkspaceMovePlanSchema },
  moveToWorkspace: { action: "admin", input: ProjectWorkspaceMoveInputSchema, output: ProjectWorkspaceMoveResultSchema },
} as const satisfies Record<string, ResourceOperationSchema>;

export type ProjectWorkspaceMoveInput = Static<typeof ProjectWorkspaceMoveInputSchema>;
export type ProjectWorkspaceMovePlan = Static<typeof ProjectWorkspaceMovePlanSchema>;
export type ProjectWorkspaceMoveResult = Static<typeof ProjectWorkspaceMoveResultSchema>;
