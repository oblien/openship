import { EnvPhaseSchema } from "./environment-scope";
import { Type, type Static } from "@sinclair/typebox";
import { UpdateRevisionSchema } from "./deployments";
import { GitHubDeploymentChecksSchema } from "./deployment-checks";
import {
  CreateProjectEnvironmentBody,
  MergeEnvVarsBody,
  ResourceTierEnum,
  SetBranchBody,
  SetOptionsBody,
  SetSleepModeBody,
  UpdateResourcesBody,
  LinkRepoBody,
  SetReleaseSourceBody,
  SetAutoDeployBody,
} from "./project-inputs";
import {
  DeploymentHistoryFilters,
  DeploymentPageSchema,
  LogEntrySchema,
} from "./deployment-resources";
import { AppError } from "@repo/core";
import { ProjectSchema } from "./projects";
import { EnvRevealKeysSchema } from "./env-reveal";
import { ExternalSecretSchemas, ExternalSecretRefSchema } from "./external-secrets";
import { EnvironmentScopeSchema } from "./environment-scope";
import type { ResourceOperationSchema, ResourceOperations } from "./resource-operations";
import { ProjectIntegrationSchemas } from "./project-integrations";
import {
  ProjectRoutingSchemas,
  ProjectRoutingClaimSchema,
  ProjectRoutingRetrySchema,
} from "./project-routing";
import { ProjectLogSchemas } from "./project-logs";
import { ProjectRuntimeLogsInputSchema, ProjectRuntimeRolesSchema, RuntimeRoleConfigurationSchema, RuntimeRoleConfigurationInputSchema } from "./project-runtime";
import { ProjectTransferSchemas } from "./project-transfer";
import { AppProjectSchemas } from "./apps";
import { ProjectClusterSchemas } from "./project-cluster";
import { WorkloadScalingSchemas } from "./workload-scaling";
import { ProjectDatabaseSchemas } from "./cluster-database";
import { ProjectVolumeSchemas } from "./cluster-storage";
import { BranchPageInput, BranchPaginationSchema } from "./github";

const nullableString = Type.Union([Type.String(), Type.Null()]);
export const ProjectEnvironmentSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  name: Type.String(),
  slug: Type.String(),
  type: Type.String(),
  gitBranch: Type.String(),
  projectSlug: Type.String(),
  activeDeploymentId: Type.Optional(nullableString),
  latestDeploymentStatus: nullableString,
  primaryDomain: Type.Optional(nullableString),
  version: nullableString,
  isApp: Type.Boolean(),
  gitProvider: nullableString,
});
export type ProjectEnvironment = Static<typeof ProjectEnvironmentSchema>;
export const EnvironmentVariableSchema = Type.Object({
  phase: Type.Optional(EnvPhaseSchema),
  externalSecret: Type.Optional(ExternalSecretRefSchema),
  id: Type.String({ minLength: 1 }),
  key: Type.String(),
  value: Type.String(),
  environment: Type.String(),
  isSecret: Type.Boolean(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});
export type EnvironmentVariable = Static<typeof EnvironmentVariableSchema>;
const ResourceValuesSchema = Type.Object({
  cpuCores: Type.Number(),
  memoryMb: Type.Number(),
  diskMb: Type.Number(),
});
export const ProjectResourcesSchema = Type.Object({
  production: ResourceValuesSchema,
  build: ResourceValuesSchema,
  buildMode: Type.Optional(Type.Union([Type.Literal("automatic"), Type.Literal("custom")])),
  sleepMode: Type.String(),
  port: Type.Number(),
  tier: ResourceTierEnum(),
  requiresLimit: Type.Boolean(),
  capacity: Type.Optional(
    Type.Object({
      cpuCores: Type.Number(),
      memoryMb: Type.Number(),
      source: Type.Union([Type.Literal("docker"), Type.Literal("local"), Type.Literal("unknown")]),
    }),
  ),
});
export const CloneTokenStateSchema = Type.Object({
  hasToken: Type.Boolean(),
  setAt: nullableString,
});
export const UpdateCloneTokenSchema = Type.Object({
  token: Type.Union([Type.String({ maxLength: 16384 }), Type.Null()]),
});
export const ProjectDeletionPreviewSchema = Type.Object({
  projectId: Type.String(),
  projectName: Type.String(),
  selfHosted: Type.Boolean(),
  services: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      image: nullableString,
      volumes: Type.Array(Type.String()),
      hasContainer: Type.Boolean(),
    }),
  ),
  deploymentVolumes: Type.Array(Type.String()),
  networks: Type.Array(Type.String()),
  totalVolumes: Type.Number(),
  /** Older installations omit this list. Clients must then keep DNS untouched. */
  customDomains: Type.Optional(Type.Array(Type.String())),
});
const message = Type.Object({ success: Type.Boolean(), message: Type.String() });

/** Optional precondition for actions reviewed against a particular live release. */
export const ProjectDeploymentGuard = Type.Object({
  expectedDeploymentId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});

export const RemoveProjectSchema = Type.Object({
  ...ProjectDeploymentGuard.properties,
  force: Type.Optional(Type.Boolean()),
  forceOrphan: Type.Optional(Type.Boolean()),
  wipeVolumes: Type.Optional(Type.Boolean()),
  recordOnly: Type.Optional(Type.Boolean()),
  /** Delete the Openship-managed DNS records of the project's custom domains. Opt-in. */
  deleteDnsRecords: Type.Optional(Type.Boolean()),
});
export type RemoveProjectInput = Static<typeof RemoveProjectSchema>;
export function normalizeProjectDeleteOptions(input: RemoveProjectInput) {
  const options = {
    force: !!input.force || !!input.forceOrphan,
    forceOrphan: !!input.forceOrphan,
    wipeVolumes: !!input.wipeVolumes,
    recordOnly: !!input.recordOnly,
    deleteDnsRecords: !input.recordOnly && input.deleteDnsRecords === true,
  };
  if (options.recordOnly && (options.wipeVolumes || options.forceOrphan))
    throw new AppError(
      "recordOnly cannot be combined with wipeVolumes or forceOrphan",
      400,
      "INVALID_DELETE_OPTIONS",
    );
  return options;
}
export const ProjectTeardownStepSchema = Type.Object({
  step: Type.String(),
  status: Type.Union([Type.Literal("ok"), Type.Literal("failed"), Type.Literal("skipped")]),
  details: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});
export const RemoveProjectResultSchema = Type.Object({
  ok: Type.Boolean(),
  message: Type.String(),
  steps: Type.Array(ProjectTeardownStepSchema),
  unrecoverable: Type.Optional(Type.Array(ProjectTeardownStepSchema)),
  orphaned: Type.Optional(
    Type.Array(Type.Object({ ref: Type.String(), label: Type.String(), serverId: nullableString })),
  ),
  unlinked: Type.Optional(
    Type.Array(
      Type.Object({
        linkId: Type.String(),
        projectId: Type.String(),
        projectName: Type.String(),
        envKey: Type.String(),
      }),
    ),
  ),
});
export type RemoveProjectResult = Static<typeof RemoveProjectResultSchema>;

const webhookStrategy = Type.Union([
  Type.Literal("app"),
  Type.Literal("domain"),
  Type.Literal("repo"),
  Type.Literal("none"),
]);
export const ProjectGitInfoSchema = Type.Union([
  Type.Object({
    success: Type.Literal(false),
    error: Type.String(),
    code: Type.Literal("NO_REPOSITORY"),
  }),
  Type.Object({
    success: Type.Literal(true),
    owner: Type.String(),
    repo: Type.String(),
    branch: Type.String(),
    provider: Type.String(),
    commits: Type.Array(
      Type.Object({
        sha: Type.String(),
        message: Type.String(),
        author: Type.String(),
        author_avatar: Type.String(),
        date: Type.String(),
        url: Type.String(),
      }),
    ),
    auto_deploy: Type.Boolean(),
    github_checks: Type.Optional(GitHubDeploymentChecksSchema),
    github_checks_delivery: Type.Optional(Type.Union([Type.Object({
      error: nullableString,
      updatedAt: Type.String(),
      pending: nullableString,
    }), Type.Null()])),
    webhook_strategy: webhookStrategy,
    webhook_active: Type.Boolean(),
    webhook_domain: nullableString,
    available_strategies: Type.Array(webhookStrategy),
    verified_domains: Type.Array(Type.Object({ hostname: Type.String(), ssl: Type.Boolean() })),
    installation_installed: Type.Boolean(),
    install_url: Type.Optional(Type.String()),
    default_rollback_strategy: Type.String(),
  }),
]);
export const ProjectDetailsSchema = Type.Object({
  project: Type.Intersect([
    ProjectSchema,
    Type.Object({
      managedMailServiceId: Type.Optional(Type.String()),
      routingClaims: Type.Optional(Type.Array(ProjectRoutingClaimSchema)),
      routingRetry: Type.Optional(Type.Union([ProjectRoutingRetrySchema, Type.Null()])),
      serviceCount: Type.Integer({ minimum: 0 }),
      hasMultipleServices: Type.Boolean(),
      projectType: Type.Union([
        Type.Literal("app"),
        Type.Literal("services"),
        Type.Literal("monorepo"),
      ]),
      latestDeploymentId: nullableString,
      latestDeploymentStatus: nullableString,
      latestDeploymentBlocked: Type.Boolean(),
      webhookStrategy: Type.Union([webhookStrategy, Type.Null()]),
      webhookActive: Type.Boolean(),
      options: Type.Object({
        buildCommand: Type.String(),
        outputDirectory: Type.String(),
        productionPaths: Type.String(),
        installCommand: Type.String(),
        runtimeInstallCommand: Type.Optional(Type.String()),
        startCommand: Type.String(),
        productionPort: Type.String(),
        hasServer: Type.Boolean(),
        hasBuild: Type.Boolean(),
        workloadType: Type.Union([
          Type.Literal("web"),
          Type.Literal("worker"),
          Type.Literal("static"),
        ]),
        rootDirectory: Type.String(),
        volumes: Type.Union([Type.Array(Type.String()), Type.Null()]),
        resolvedVolumes: Type.Array(Type.String()),
        isLoading: Type.Boolean(),
        error: Type.Null(),
      }),
    }),
  ]),
  environments: Type.Array(ProjectEnvironmentSchema),
});
export type ProjectDetails = Static<typeof ProjectDetailsSchema>;
export const ProjectPendingActionSchema = Type.Object({
  id: Type.String(),
  kind: Type.Union(
    (
      [
        "deploy_blocked",
        "prompt",
        "partial_decision",
        "routing_unsynced",
        "runtime_health",
        "domain_unverified",
        "ssl_error",
        "port_advisory",
        "routing_rules_dropped",
      ] as const
    ).map((value) => Type.Literal(value)),
  ),
  severity: Type.Union([Type.Literal("action_required"), Type.Literal("advisory")]),
  title: Type.String(),
  message: Type.String(),
  details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  expiresAt: Type.Optional(Type.String()),
  resolveWith: Type.Array(
    Type.Object({
      label: Type.String(),
      destructive: Type.Optional(Type.Boolean()),
      method: Type.Union([Type.Literal("POST"), Type.Literal("DELETE")]),
      path: Type.String(),
      body: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }),
  ),
});
const nullableNumber = Type.Union([Type.Number(), Type.Null()]);
const driftBase = {
  supported: Type.Literal(true),
  behind: Type.Boolean(),
  latestInProgress: Type.Boolean(),
  inProgressDeploymentId: Type.Optional(nullableString),
};
export const ProjectDriftSchema = Type.Union([
  Type.Object({ supported: Type.Literal(false) }),
  Type.Object({
    ...driftBase,
    mode: Type.Literal("commit"),
    branch: Type.String(),
    latestSha: nullableString,
    latestMessage: nullableString,
    deployedSha: nullableString,
    changes: Type.Optional(Type.Object({
      fileCount: Type.Integer(),
      scope: Type.Union([Type.Literal("all"), Type.Literal("services"), Type.Literal("skip")]),
      builds: Type.Array(Type.String()),
      updateRevision: Type.Optional(UpdateRevisionSchema),
    })),
  }),
  Type.Object({
    ...driftBase,
    mode: Type.Literal("release"),
    latestVersion: nullableString,
    currentVersion: nullableString,
    pinned: Type.Boolean(),
  }),
  Type.Object({
    ...driftBase,
    mode: Type.Literal("image"),
    unverified: Type.Optional(Type.Boolean()),
    services: Type.Array(
      Type.Object({
        serviceId: Type.String(),
        name: Type.String(),
        ref: Type.String(),
        deployedDigest: nullableString,
        latestDigest: nullableString,
        behind: Type.Boolean(),
        unknown: Type.Optional(Type.Boolean()),
      }),
    ),
  }),
]);

export const ProjectControlSchemas = {
  ...ExternalSecretSchemas,
  ...ProjectDatabaseSchemas,
  ...ProjectVolumeSchemas,
  ...AppProjectSchemas,
  ...ProjectTransferSchemas,
  ...ProjectLogSchemas,
  ...ProjectIntegrationSchemas,
  ...ProjectRoutingSchemas,
  remove: {
    action: "admin",
    input: RemoveProjectSchema,
    optionalInput: true,
    output: RemoveProjectResultSchema,
  },
  getInfo: { action: "read", output: ProjectDetailsSchema },
  getGitInfo: { action: "read", output: ProjectGitInfoSchema },
  listBranches: {
    action: "read",
    input: BranchPageInput,
    optionalInput: true,
    output: Type.Object({
      data: Type.Array(
        Type.Object({ name: Type.String(), sha: Type.String(), protected: Type.Boolean() }),
      ),
      pagination: BranchPaginationSchema,
    }),
  },
  linkRepo: {
    action: "write",
    input: LinkRepoBody,
    output: Type.Object({
      success: Type.Boolean(),
      owner: Type.String(),
      repo: Type.String(),
      branch: Type.String(),
      webhook_strategy: webhookStrategy,
      auto_deploy: Type.Boolean(),
    }),
  },
  setReleaseImageSource: { action: "write", input: SetReleaseSourceBody, output: ProjectSchema },
  setAutoDeploy: {
    action: "write",
    input: SetAutoDeployBody,
    output: Type.Object({
      success: Type.Boolean(),
      auto_deploy: Type.Boolean(),
      webhook_strategy: webhookStrategy,
    }),
  },
  setWebhookDomain: {
    action: "write",
    input: Type.Object({ domain: nullableString }),
    output: Type.Object({
      success: Type.Boolean(),
      webhook_domain: nullableString,
      webhook_url: Type.Optional(Type.String()),
    }),
  },
  listDeployments: {
    action: "read",
    capability: "deployments:read",
    input: Type.Object({
      ...DeploymentHistoryFilters,
      page: Type.Optional(Type.Integer({ minimum: 1 })),
      perPage: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
      environment: Type.Optional(Type.String()),
    }),
    optionalInput: true,
    output: DeploymentPageSchema,
  },
  deploymentSession: {
    action: "read",
    output: Type.Object({
      session: Type.Union([
        Type.Null(),
        Type.Object({
          id: Type.String(),
          deploymentId: nullableString,
          status: Type.String(),
          durationMs: nullableNumber,
        }),
      ]),
    }),
  },
  clearBuildCache: {
    action: "admin",
    output: Type.Object({
      success: Type.Boolean(),
      hostScoped: Type.Literal(true),
      target: Type.String(),
      serverId: nullableString,
      cachesDeleted: Type.Integer(),
      bytesReclaimed: Type.Number(),
    }),
  },
  buildCacheMigration: {
    action: "write",
    input: Type.Object({
      serviceId: Type.Optional(Type.String()),
      remove: Type.Optional(Type.Array(Type.String({ maxLength: 500 }), { maxItems: 50 })),
    }),
    output: Type.Object({
      candidates: Type.Array(Type.Object({ spec: Type.String(), target: Type.String() })),
      canMigrate: Type.Boolean(),
      deploymentId: nullableString,
      removed: Type.Array(Type.String()),
    }),
  },
  configurePreviews: {
    action: "write",
    input: Type.Object({
      enabled: Type.Boolean(),
      comments: Type.Boolean(),
      baseDomain: Type.Optional(Type.String({ maxLength: 200 })),
      protectionHostname: Type.Optional(Type.String({ minLength: 1, maxLength: 253 })),
    }),
    output: Type.Object({
      settings: Type.Object({
        enabled: Type.Boolean(),
        comments: Type.Boolean(),
        baseDomain: Type.Optional(Type.String()),
        protectionHostname: Type.Optional(Type.String()),
      }),
    }),
  },
  listPreviews: {
    action: "read",
    output: Type.Object({
      settings: Type.Union([
        Type.Object({
          enabled: Type.Boolean(),
          comments: Type.Boolean(),
          baseDomain: Type.Optional(Type.String()),
          protectionHostname: Type.Optional(Type.String()),
        }),
        Type.Null(),
      ]),
      previews: Type.Array(
        Type.Object({
          id: Type.String(),
          number: Type.Integer(),
          projectId: nullableString,
          status: Type.String(),
          url: nullableString,
          error: nullableString,
          headSha: nullableString,
        }),
      ),
    }),
  },

  getRollbackCapacity: {
    action: "read",
    output: Type.Object({
      window: Type.Integer(),
      source: Type.Union([Type.Literal("explicit"), Type.Literal("instance-default")]),
      explicit: nullableNumber,
      snapshotSizeBytes: nullableNumber,
      measuredAt: nullableString,
      diskFreeBytes: nullableNumber,
      diskTotalBytes: nullableNumber,
      maxWindow: Type.Integer(),
      diskBudgetFraction: Type.Number(),
      strategy: Type.String(),
    }),
  },
  checkPorts: {
    action: "read",
    output: Type.Array(
      Type.Object({
        port: Type.Number(),
        listening: Type.Boolean(),
        checked: Type.Boolean(),
        loopbackOnly: Type.Optional(Type.Boolean()),
        serviceId: Type.Optional(Type.String()),
        serviceName: Type.Optional(Type.String()),
        skippedReason: Type.Optional(Type.String()),
      }),
    ),
  },
  checkOutput: {
    action: "read",
    output: Type.Array(
      Type.Object({
        path: Type.String(),
        servedPath: Type.Optional(Type.String()),
        found: Type.Boolean(),
        hasIndex: Type.Boolean(),
        checked: Type.Boolean(),
        status: Type.Optional(Type.Number()),
        served: Type.Optional(Type.Boolean()),
      }),
    ),
  },
  getPendingActions: {
    action: "read",
    output: Type.Object({ actions: Type.Array(ProjectPendingActionSchema) }),
  },
  getCommitStatus: { action: "read", output: ProjectDriftSchema },
  listEnvironments: { action: "read", output: Type.Array(ProjectEnvironmentSchema) },
  createEnvironment: {
    action: "write",
    input: CreateProjectEnvironmentBody,
    output: ProjectEnvironmentSchema,
  },
  listEnvVars: {
    action: "read",
    input: Type.Object({ environment: Type.Optional(Type.String()) }),
    optionalInput: true,
    output: Type.Array(EnvironmentVariableSchema),
  },
  mergeEnvVars: {
    action: "write",
    input: MergeEnvVarsBody,
    output: Type.Object({
      upserted: Type.Integer(),
      deleted: Type.Integer(),
      warnings: Type.Optional(Type.Array(Type.String())),
    }),
  },
  // GH-1836: project-level counterpart of the service env-reveal — real values
  // for named keys in the shared (serviceId IS NULL) store only. Write action
  // so the read-only masked list can never reach plaintext.
  revealEnv: {
    action: "write",
    input: Type.Object(
      {
        keys: EnvRevealKeysSchema,
        environment: Type.Optional(EnvironmentScopeSchema),
      },
      { additionalProperties: false },
    ),
    output: Type.Record(Type.String(), Type.String()),
  },
  getResources: { action: "read", output: ProjectResourcesSchema },
  migrateCommandEnvironment: {
    action: "write",
    input: Type.Object({
      environment: Type.Union([
        Type.Literal("production"),
        Type.Literal("preview"),
        Type.Literal("development"),
      ]),
      serviceId: Type.Optional(Type.String({ minLength: 1 })),
      commands: Type.Object({
        installCommand: Type.Optional(Type.String({ maxLength: 1000 })),
        buildCommand: Type.Optional(Type.String({ maxLength: 1000 })),
        startCommand: Type.Optional(Type.String({ maxLength: 1000 })),
      }),
    }),
    output: Type.Object({
      keys: Type.Array(Type.String()),
      commands: Type.Record(Type.String(), Type.String()),
    }),
  },

  ...ProjectClusterSchemas,
  ...WorkloadScalingSchemas,
  updateResources: { action: "write", input: UpdateResourcesBody, output: ProjectResourcesSchema },
  setSleepMode: {
    action: "write",
    input: SetSleepModeBody,
    output: Type.Object({ success: Type.Boolean(), sleepMode: Type.String() }),
  },
  setOptions: { action: "write", input: SetOptionsBody, output: ProjectSchema },
  setBranch: {
    action: "write",
    input: SetBranchBody,
    output: Type.Object({ success: Type.Boolean(), branch: Type.String() }),
  },
  enable: { action: "write", output: message },
  disable: { action: "write", input: ProjectDeploymentGuard, optionalInput: true, output: message },
  retryRouting: {
    action: "write",
    output: Type.Object({
      ok: Type.Boolean(),
      error: Type.Optional(Type.String()),
      warning: Type.Optional(Type.String()),
    }),
  },
  runtimeLogs: {
    action: "read",
    input: ProjectRuntimeLogsInputSchema,
    optionalInput: true,
    output: Type.Array(LogEntrySchema),
  },
  getRuntimeRoles: { action: "read", output: ProjectRuntimeRolesSchema },
  getRuntimeRoleConfiguration: { action: "read", output: RuntimeRoleConfigurationSchema },
  configureRuntimeRoles: { action: "write", input: RuntimeRoleConfigurationInputSchema,
    output: Type.Object({ deploymentId: Type.String() }) },
  getCloneToken: { action: "read", output: CloneTokenStateSchema },
  updateCloneToken: {
    action: "admin",
    input: UpdateCloneTokenSchema,
    output: CloneTokenStateSchema,
  },
  deletionPreview: { action: "read", output: ProjectDeletionPreviewSchema },
} as const satisfies Record<string, ResourceOperationSchema>;
export type ProjectControlOperations = ResourceOperations<typeof ProjectControlSchemas>;
export type RollbackCapacity = Static<typeof ProjectControlSchemas.getRollbackCapacity.output>;
