import { Type, type Static } from "@sinclair/typebox";
import { MAX_CLUSTER_REPLICAS } from "@repo/core";
import type { ResourceOperationSchema } from "./resource-operations";
const replicaCount = Type.Integer({ minimum: 1, maximum: MAX_CLUSTER_REPLICAS });
const imageRepository = Type.Optional(Type.String({ minLength: 3, maxLength: 255 }));
const nullableString = Type.Union([Type.String(), Type.Null()]);
export const ClusterWorkloadConfigSchema = Type.Object(
  {
    replicas: replicaCount,
    imageRepository,
    mounts: Type.Optional(
      Type.Array(
        Type.Object(
          {
            name: Type.String({ minLength: 1, maxLength: 63 }),
            mountPath: Type.String({ minLength: 2, maxLength: 255 }),
            readOnly: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        { maxItems: 16 },
      ),
    ),
  },
  { additionalProperties: false },
);
export const ClusterWorkloadStatusSchema = Type.Object({
  desired: Type.Integer(),
  ready: Type.Integer(),
  available: Type.Integer(),
  updated: Type.Integer(),
  generation: Type.Integer(),
  observedGeneration: Type.Integer(),
  message: nullableString,
  pods: Type.Array(
    Type.Object({
      name: Type.String(),
      nodeName: nullableString,
      serverId: Type.Optional(nullableString),
      serverName: Type.Optional(nullableString),
      ready: Type.Boolean(),
      phase: Type.String(),
      restarts: Type.Integer(),
    }),
  ),
});
export const ProjectClusterSchema = Type.Object({
  clusterId: nullableString,
  serverId: Type.Optional(nullableString),
  config: Type.Union([ClusterWorkloadConfigSchema, Type.Null()]),
  /** An existing Docker release may move only to its own registered Swarm manager. */
  canMigrateToSwarm: Type.Optional(Type.Literal(true)),
  requiresImageRepository: Type.Optional(Type.Boolean()),
  unavailableReason: Type.Optional(nullableString),
  /** Restrictions on choosing a new destination. The current cluster stays selectable. */
  targetRestrictions: Type.Optional(
    Type.Object({ k3s: Type.Optional(Type.String()), swarm: Type.Optional(Type.String()) }),
  ),
  updatedAt: Type.String(),
  activeDeploymentId: nullableString,
  activeClusterId: nullableString,
  activeReplicas: Type.Optional(replicaCount),
  internalHost: nullableString,
  observedAt: Type.Optional(nullableString),
  status: Type.Union([ClusterWorkloadStatusSchema, Type.Null()]),
  error: nullableString,
});
export const SetProjectClusterSchema = Type.Object(
  {
    clusterId: nullableString,
    config: Type.Optional(ClusterWorkloadConfigSchema),
    expectedUpdatedAt: Type.String(),
    stateless: Type.Optional(Type.Literal(true)),
    acknowledgePlacement: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);
export const ProjectClusterSchemas = {
  getClusterWorkload: { action: "read", output: ProjectClusterSchema },
  setClusterTarget: {
    action: "write",
    input: SetProjectClusterSchema,
    output: ProjectClusterSchema,
  },
  scaleClusterWorkload: {
    action: "write",
    input: Type.Object(
      {
        replicas: replicaCount,
        expectedDeploymentId: Type.String(),
        migration: Type.Optional(
          Type.Object(
            {
              clusterId: Type.String({ minLength: 1, maxLength: 128 }),
              imageRepository,
              acknowledgeDowntime: Type.Literal(true),
              stateless: Type.Literal(true),
            },
            { additionalProperties: false },
          ),
        ),
        expectedUpdatedAt: Type.String(),
      },
      { additionalProperties: false },
    ),
    output: Type.Object({ deploymentId: Type.String() }),
  },
} as const satisfies Record<string, ResourceOperationSchema>;
export type ProjectCluster = Static<typeof ProjectClusterSchema>;
