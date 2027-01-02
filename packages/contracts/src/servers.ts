import { providerBinding } from "./providers";
import { EdgePagesSchema } from "./edge-pages";
import { ServerSecuritySchemas } from "./server-security";
import {
  NetworkCollectionSchemas,
  ComputeClusterCollectionSchemas,
  ComputeClusterSchema,
  ServerInfrastructureSchema,
} from "./infrastructure-resources";
import { ClusterRuntimeCollectionSchemas } from "./cluster-runtime";
import { SwarmInspectionInputSchema, SwarmInspectionSchema, ConnectSwarmInputSchema } from "./server-swarm";
import { ClusterStorageCollectionSchemas } from "./cluster-storage";
import { ManagedServerResourceSchemas } from "./server-managed";
import { Type, type Static } from "@sinclair/typebox";
import { AnalyticsRangeSchema } from "./analytics";
import { AgentExecBody } from "./exec";
import { CloudWorkspaceSchema, CloudWorkspaceUsageSchema, CloudWorkspaceResizePreviewSchema, CreateManagedServerInputSchema, ResizeManagedServerInputSchema, RemoveManagedServerInputSchema } from "./cloud-workspaces";
import { ServerClusterCollectionSchemas, NetworkHostObservationSchema } from "./server-clusters";
import {
  ServerTunnelSchema,
  SaveServerTunnelInputSchema,
  ServerTunnelInputSchema,
  StartServerTunnelResultSchema,
} from "./server-tunnels";
import { AgentExecResultSchema } from "./services";
import { ResourceIdSchema, type DeploymentEvent } from "./deployment-resources";
import type {
  ResourceOperationSchema,
  ResourceOperations,
  ScopedOperations,
} from "./resource-operations";
import {
  ServerContainerInputSchema,
  ApplyAllServerContainersInputSchema,
  ServerContainerStatusSchema,
  ServerContainerViewSchema,
  ServerContainerGroupSchema,
  ServerContainerIssuesSchema,
  ApplyingServerContainersSchema,
  ApplyAllServerContainersResultSchema,
  ServerContainerApplySessionSchema,
  type ServerContainerInput,
  type ApplyServerContainerInput,
} from "./server-containers";

const ConsumerResource = Type.Union([Type.Literal("compute"), Type.Literal("disk")]);
/** Host stats by default, managed allocation usage, or the open Activity view. */
export const ServerMonitorFormatSchema = Type.Union([Type.Literal("stats"), Type.Literal("usage"), ConsumerResource]);
export interface ServerMonitorOptions {
  signal?: AbortSignal;
  format?: Static<typeof ServerMonitorFormatSchema>;
}
export const ResourceUsageSampleSchema = Type.Pick(CloudWorkspaceUsageSchema, [
  "measuredAt", "cpuPercent", "memoryUsedMb", "memoryAvailableMb",
  "diskUsedMb", "diskAvailableMb", "diskTotalMb",
]);
export type ResourceUsageSample = Static<typeof ResourceUsageSampleSchema>;

const ServerProcessesSchema = Type.Array(Type.Object({
  pid: Type.Number(), name: Type.String(), cpuPercent: Type.Number(), memoryMb: Type.Number(),
  threads: Type.Optional(Type.Number()), cpuSeconds: Type.Optional(Type.Number()),
}));

const ServerUsageConsumersInput = Type.Object({
  resource: ConsumerResource,
}, { additionalProperties: false });

const measuredValue = Type.Union([Type.Number(), Type.Null()]);
export const ServerUsageConsumersSchema = Type.Object({
  measuredAt: Type.String(),
  partial: Type.Boolean(),
  processes: ServerProcessesSchema,
  recorded: Type.Optional(Type.Boolean()),
  host: Type.Optional(Type.Object({
    cpuPercent: Type.Number(),
    cpuCores: Type.Optional(Type.Integer({ minimum: 1 })),
    cpuByCore: Type.Optional(Type.Array(Type.Object({
      id: Type.Integer({ minimum: 0 }),
      percent: Type.Number({ minimum: 0, maximum: 100 }),
    }))),
    memoryUsedMb: Type.Number(),
    memoryTotalMb: Type.Number(),
    diskUsedMb: Type.Number(),
    diskTotalMb: Type.Number(),
  })),
  storage: Type.Optional(Type.Object({
    images: measuredValue,
    layers: measuredValue,
    volumes: measuredValue,
    cache: measuredValue,
  })),
  projects: Type.Array(Type.Object({
    id: Type.String(),
    name: Type.String(),
    environment: Type.String(),
    deploymentId: Type.String(),
    cpuPercent: measuredValue,
    memoryMb: measuredValue,
    diskBytes: measuredValue,
    storage: Type.Optional(Type.Object({ layers: Type.Number(), volumes: Type.Number() })),
    containers: Type.Optional(Type.Array(Type.Object({
      service: Type.String(), cpuPercent: measuredValue, memoryMb: Type.Number(),
    }))),
    canStop: Type.Boolean(),
    canDelete: Type.Boolean(),
  })),
});
export type ServerUsageConsumers = Static<typeof ServerUsageConsumersSchema>;
export type ServerUsageConsumersInput = Static<typeof ServerUsageConsumersInput>;

/**
 * Whole-server usage over time, with the share each project took.
 *
 * Every CPU figure here is a share of the WHOLE server (0-100), including the
 * per-project and per-process ones, so they can be stacked under the server total.
 * `other*` is what remains after the listed projects: the system itself, services no
 * project owns, and projects the caller cannot read.
 */
export const ServerUsageHistorySchema = Type.Object({
  granularityMinutes: Type.Number(),
  projects: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
  buckets: Type.Array(Type.Object({
    /** Bucket start, epoch minutes. */
    minute: Type.Number(),
    /** False when no sample landed here, so a chart can draw a gap, not a zero. */
    hasData: Type.Boolean(),
    cpuPercent: Type.Number(),
    load1: Type.Number(),
    memoryUsedMb: Type.Number(),
    memoryTotalMb: Type.Number(),
    diskUsedMb: Type.Number(),
    diskTotalMb: Type.Number(),
    /** Time covered by consecutive samples. Excludes gaps and incomplete intervals. */
    counterSeconds: Type.Number(),
    /** Bytes moved DURING the bucket. */
    networkRxBytes: Type.Number(),
    networkTxBytes: Type.Number(),
    diskReadBytes: Type.Number(),
    diskWriteBytes: Type.Number(),
    projects: Type.Array(Type.Object({ id: Type.String(), cpuPercent: Type.Number(), memoryMb: Type.Number() })),
    otherCpuPercent: Type.Number(),
    otherMemoryMb: Type.Number(),
    processMinute: Type.Number(),
    /** The heaviest processes at the busiest sample in the bucket. */
    processes: ServerProcessesSchema,
  })),
});
export type ServerUsageHistory = Static<typeof ServerUsageHistorySchema>;

import { SourceMachineSchema } from "./compute/schemas";
const nullableString = Type.Union([Type.String(), Type.Null()]);
export const ServerNetworkSettingsSchema = Type.Object({
  internetAccess: Type.Union([Type.Boolean(), Type.Null()]),
  ingressPorts: Type.Array(Type.Integer({ minimum: 1, maximum: 65535 })),
  ingressAll: Type.Optional(Type.Boolean()),
  egress: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
  privateIp: Type.Optional(nullableString),
  outboundIp: Type.Optional(nullableString),
  outboundMode: Type.Optional(nullableString),
  revision: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
}, { additionalProperties: false });
const connectionFields = {
  name: Type.Optional(nullableString),
  sshHost: Type.Optional(nullableString),
  sshPort: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 65535 }), Type.Null()])),
  sshUser: Type.Optional(nullableString),
  sshAuthMethod: Type.Optional(
    Type.Union([
      Type.Literal("password"),
      Type.Literal("key"),
      Type.Literal("agent"),
      Type.Literal(""),
      Type.Null(),
    ]),
  ),
  sshPassword: Type.Optional(nullableString),
  sshHostFingerprint: Type.Optional(Type.String({ pattern: "^SHA256:[A-Za-z0-9+/]{43}$" })),
  sshKeyPath: Type.Optional(nullableString),
  sshPrivateKey: Type.Optional(nullableString),
  sshKeyPassphrase: Type.Optional(nullableString),
  sshJumpHost: Type.Optional(nullableString),
  sshTransport: Type.Optional(Type.Union([Type.Literal("direct"), Type.Literal("cloudflare")])),
  sshArgs: Type.Optional(nullableString),
};
export const SshServerInputSchema = Type.Object(
  {
    ...connectionFields,
    purpose: Type.Optional(Type.Union([Type.Literal("deployment"), Type.Literal("build_only")])),
    sourceMachine: Type.Optional(SourceMachineSchema),
    sshHost: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export const CreateServerInputSchema = Type.Union([SshServerInputSchema,
  Type.Object({ oblienCredentialId: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false })]);
/** Manual GPU mark: "yes"/"no" override the probe, `null` goes back to following it. */
export const GpuOverrideSchema = Type.Union([Type.Literal("yes"), Type.Literal("no"), Type.Null()]);
/** Bounds shared with the `servers_build_cache_budget_check` database constraint. */
export const BUILD_CACHE_BUDGET_MIN_BYTES = 1024 ** 3;
export const BUILD_CACHE_BUDGET_MAX_BYTES = 64 * 1024 ** 4;
/** Managed build-cache budget in bytes; `null` returns to the automatic share of the disk. */
export const BuildCacheBudgetSchema = Type.Union([
  Type.Integer({ minimum: BUILD_CACHE_BUDGET_MIN_BYTES, maximum: BUILD_CACHE_BUDGET_MAX_BYTES }),
  Type.Null(),
]);
export const UpdateServerInputSchema = Type.Object(
  {
    ...connectionFields,
    gpuOverride: Type.Optional(GpuOverrideSchema),
    buildCacheBudgetBytes: Type.Optional(BuildCacheBudgetSchema),
  },
  { additionalProperties: false },
);

/**
 * Whether a server can hand a GPU to a container. `detected` is what the daemon reported, `override`
 * is the operator's manual mark, and `available` is the answer that wins (manual beats probe in both
 * directions). `probed: false` means the daemon could not be read (unreachable / cloud), so
 * `detected` says nothing; the UI must not read it as "no GPU".
 */
export const ServerGpuSchema = Type.Object(
  {
    available: Type.Boolean(),
    detected: Type.Boolean(),
    count: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    override: GpuOverrideSchema,
    probed: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type ServerGpu = Static<typeof ServerGpuSchema>;
export type SshServerInput = Static<typeof SshServerInputSchema>;
export type CreateServerInput = Static<typeof CreateServerInputSchema>;
export type UpdateServerInput = Static<typeof UpdateServerInputSchema>;

/** Local server annotation; the full connection diagnosis belongs to reachability. */
export const HostChannelSchema = Type.Object(
  {
    ok: Type.Boolean(),
    channel: Type.String(),
    hint: nullableString,
  },
  { additionalProperties: false },
);

const ingressGroup = Type.Object({
  all: Type.Boolean(),
  ranges: Type.Array(Type.Object({ start: Type.Integer({ minimum: 1, maximum: 65535 }), end: Type.Integer({ minimum: 1, maximum: 65535 }) })),
});
const serverFields = {
  cloudResource: Type.Optional(Type.Object({
    ...providerBinding,
    // Only OpenShip-provisioned resources have a destructive provider lifecycle.
    destinationId: Type.Optional(Type.String()),
  })),
  destination: Type.Optional(Type.Object({ provider: Type.String(), region: Type.String(), regionLabel: Type.String() })),
  providerConsole: Type.Optional(Type.Object({ vmId: Type.String({ pattern: "^[A-Za-z0-9_-]{1,128}$" }) })),
  id: Type.String(),
  source: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("cloud")])),
  /** Canonical IDs for an explicitly linked destination, for UI selection only. */
  cloudReference: Type.Optional(Type.Object({
    serverId: Type.String(),
    workspaceId: Type.String(),
  }, { additionalProperties: false })),
  purpose: Type.Optional(Type.Union([Type.Literal("deployment"), Type.Literal("migration_source"), Type.Literal("build_only")])),
  name: nullableString,
  isLocal: Type.Boolean(),
  sshHost: nullableString,
  sshPort: Type.Union([Type.Number(), Type.Null()]),
  sshUser: nullableString,
  sshAuthMethod: nullableString,
  sshKeyPath: nullableString,
  hasStoredKeyMaterial: Type.Boolean(),
  sshJumpHost: nullableString,
  sshArgs: nullableString,
  createdAt: Type.String(),
  country: nullableString,
  sshTransport: Type.Union([Type.Literal("direct"), Type.Literal("cloudflare")]),
  connection: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("ssh"), Type.Literal("cloud"), Type.Literal("oblien")])),
  managed: Type.Optional(Type.Union([CloudWorkspaceSchema, Type.Null()])),
  terminalSessionLimit: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Absent on managed (cloud) servers, which have no GPU model. */
  gpu: Type.Optional(ServerGpuSchema),
  /**
   * Configured managed build-cache budget; null = automatic. Absent on managed (cloud) servers,
   * the local row and migration sources, which do not use managed build caches.
   */
  buildCacheBudgetBytes: Type.Optional(BuildCacheBudgetSchema),
  capabilities: Type.Optional(Type.Object({
    monitor: Type.Boolean(),
    terminal: Type.Boolean(),
    exec: Type.Boolean(),
    hostConfiguration: Type.Boolean(),
    ssh: Type.Boolean(),
    networkSettings: Type.Optional(Type.Boolean()),
    /**
     * The caller can change `buildCacheBudgetBytes`: a supported server, server admin and a
     * writable credential.
     */
    buildCacheBudget: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false })),
};
/** Explicitly excludes password, private-key material and passphrase, including ciphertext. */
export const ServerSchema = Type.Object(serverFields, { additionalProperties: false });
export const ServerDetailSchema = Type.Object(
  {
    ...serverFields,
    projectCount: Type.Integer({ minimum: 0 }),
    edgeRequired: Type.Optional(Type.Boolean()),
    hostChannel: Type.Union([HostChannelSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
export type PublicServer = Static<typeof ServerSchema>;
export type ServerDetail = Static<typeof ServerDetailSchema>;
const optionalMeasurement = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const readiness = Type.Union([Type.Boolean(), Type.Null()]);
export const BuildServerStatusSchema = Type.Object({
  online: Type.Boolean(),
  fingerprint: Type.String(),
  daemonId: nullableString,
  os: nullableString,
  architecture: Type.Union([Type.Literal("x64"), Type.Literal("arm64"), Type.Null()]),
  docker: readiness,
  buildKit: readiness,
  driver: Type.Union([Type.Literal("docker"), Type.Literal("docker-container")]),
  cpus: optionalMeasurement,
  freeMemoryBytes: optionalMeasurement,
  freeDiskBytes: optionalMeasurement,
  reason: Type.Union([
    Type.Literal("ssh"), Type.Literal("docker"), Type.Literal("platform"), Type.Literal("buildx"),
    Type.Literal("privileges"), Type.Literal("worker"), Type.Literal("unknown"), Type.Null(),
  ]),
}, { additionalProperties: false });
export type BuildServerStatus = Static<typeof BuildServerStatusSchema>;
export const ServerReachabilitySchema = Type.Object({
  reachable: Type.Boolean(),
  code: Type.String(),
  target: nullableString,
  port: Type.Union([Type.Number(), Type.Null()]),
  hint: nullableString,
  rule: nullableString,
  channel: nullableString,
});

export const ServerDeletionPreviewSchema = Type.Object({
  ok: Type.Literal(true),
  preview: Type.Object({
    serverId: Type.String(),
    serverName: nullableString,
    sshHost: Type.String(),
    isLocal: Type.Boolean(),
    workloads: Type.Array(
      Type.Object({
        id: Type.String(),
        name: Type.String(),
        slug: Type.String(),
        environmentName: nullableString,
        environmentSlug: nullableString,
        groupName: nullableString,
        isApp: Type.Boolean(),
        isControlPlane: Type.Boolean(),
        activeDeploymentId: nullableString,
      }),
    ),
    projectCount: Type.Integer({ minimum: 0 }),
    appCount: Type.Integer({ minimum: 0 }),
    alsoRemoved: Type.Object({
      mailConfigured: Type.Boolean(),
      tunnels: Type.Integer({ minimum: 0 }),
      githubRegistration: Type.Boolean(),
    }),
    alsoUnbound: Type.Object({ backupDestinations: Type.Integer({ minimum: 0 }) }),
    reachable: Type.Union([Type.Boolean(), Type.Null()]),
  }),
});
export const RemoveServerInputSchema = Type.Object(
  {
    destroyOnSource: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
const removalFields = {
  destroyOnSource: Type.Boolean(),
  workloads: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      ok: Type.Boolean(),
      orphaned: Type.Optional(Type.Integer({ minimum: 0 })),
      error: Type.Optional(Type.String()),
    }),
  ),
};
export const RemoveServerResultSchema = Type.Union([
  Type.Object({
    ...removalFields,
    ok: Type.Literal(true),
    serverRemoved: Type.Literal(true),
    removed: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    ...removalFields,
    ok: Type.Literal(false),
    serverRemoved: Type.Literal(false),
    code: Type.Literal("SERVER_WORKLOAD_TEARDOWN_FAILED"),
    error: Type.String(),
  }),
]);
export type RemoveServerResult = Static<typeof RemoveServerResultSchema>;

export const ServerModuleConsentSchema = Type.Object({
  id: Type.String(),
  version: Type.String(),
  warning: Type.Optional(Type.String()),
});
export const ServerModuleViewSchema = Type.Object({
  module: Type.String(),
  installed: Type.Boolean(),
  installedVersion: nullableString,
  migrationVersion: nullableString,
  availableVersion: nullableString,
  behind: Type.Boolean(),
  pendingConsent: Type.Array(ServerModuleConsentSchema),
  autoPending: Type.Array(Type.String()),
  catalogAvailable: Type.Boolean(),
  note: Type.Optional(Type.String()),
});
export const ServerModuleStatusSchema = Type.Object({
  id: Type.String(),
  organizationId: nullableString,
  serverId: Type.String(),
  moduleName: Type.String(),
  installedVersion: nullableString,
  migrationVersion: nullableString,
  availableVersion: nullableString,
  behind: Type.Boolean(),
  latestInProgress: Type.Boolean(),
  currentLabel: nullableString,
  latestLabel: nullableString,
  detail: Type.Union([
    Type.Object({
      pendingConsent: Type.Optional(Type.Array(ServerModuleConsentSchema)),
      autoPending: Type.Optional(Type.Array(Type.String())),
      catalogAvailable: Type.Optional(Type.Boolean()),
      note: Type.Optional(Type.String()),
    }),
    Type.Null(),
  ]),
  checkedAt: Type.String(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});
export const ServerModuleApplySchema = Type.Object({
  module: Type.String(),
  fromVersion: Type.String(),
  toVersion: Type.String(),
  appliedSteps: Type.Array(Type.String()),
  pendingConsent: Type.Array(ServerModuleConsentSchema),
  skipped: Type.Array(Type.String()),
  changed: Type.Boolean(),
  ok: Type.Boolean(),
  error: Type.Optional(Type.String()),
});
export const ServerRateLimitSchema = Type.Object({
  rps: Type.Number(),
  burst: Type.Number(),
  whitelist: Type.Array(Type.String()),
});
export const UpdateServerRateLimitSchema = Type.Partial(ServerRateLimitSchema, {
  additionalProperties: false,
});

export const ServerComponentSchema = Type.Object({
  name: Type.String(),
  label: Type.String(),
  description: Type.String(),
  installable: Type.Boolean(),
  removable: Type.Optional(Type.Boolean()),
  removeSupported: Type.Optional(Type.Boolean()),
  removeBlockedReason: Type.Optional(Type.String()),
  installed: Type.Boolean(),
  version: Type.Optional(Type.String()),
  availableVersion: Type.Optional(Type.String()),
  updateAvailable: Type.Optional(Type.Boolean()),
  running: Type.Optional(Type.Boolean()),
  healthy: Type.Boolean(),
  message: Type.String(),
  optional: Type.Optional(Type.Boolean()),
});
export const CheckServerInputSchema = Type.Object(
  { components: Type.Optional(Type.Array(Type.String())) },
  { additionalProperties: false },
);
export const CheckServerResultSchema = Type.Object({
  components: Type.Array(ServerComponentSchema),
  ready: Type.Boolean(),
  missing: Type.Array(Type.String()),
});
export const ServerInstallerConfigSchema = Type.Object(
  {
    acmeEmail: Type.Optional(Type.String()),
    domain: Type.Optional(Type.String()),
    reinstall: Type.Optional(Type.Boolean()),
    // Kept for HTTP compatibility; the engine always replaces it with its own pinned image.
    edgeImage: Type.Optional(Type.String()),
    edgePolicy: Type.Optional(
      Type.Object(
        {
          mode: Type.Literal("takeover"),
          stopTargets: Type.Array(
            Type.Object(
              {
                port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
                unit: Type.Optional(Type.String()),
                pid: Type.Optional(Type.Integer({ minimum: 1 })),
                container: Type.Optional(Type.String()),
                label: Type.Optional(Type.String()),
              },
              { additionalProperties: false },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export const ServerComponentInputSchema = Type.Object(
  {
    component: Type.String({ minLength: 1 }),
    config: Type.Optional(ServerInstallerConfigSchema),
  },
  { additionalProperties: false },
);
export const InstallServerComponentsInputSchema = Type.Object(
  {
    components: Type.Array(Type.String(), { minItems: 1 }),
    config: Type.Optional(ServerInstallerConfigSchema),
  },
  { additionalProperties: false },
);
export type InstallServerComponentsInput = Static<typeof InstallServerComponentsInputSchema>;
export const ServerComponentResultSchema = Type.Object({
  component: Type.String(),
  success: Type.Boolean(),
  version: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  logs: Type.Optional(Type.Array(Type.String())),
});
export const ServerConnectionTestResultSchema = Type.Object({
  ok: Type.Boolean(),
  message: Type.String(),
  code: Type.Optional(Type.String()),
});
export const ServerPortScanSchema = Type.Object({
  listeners: Type.Array(
    Type.Object({
      proto: Type.Union([Type.Literal("tcp"), Type.Literal("udp")]),
      family: Type.Union([Type.Literal("ipv4"), Type.Literal("ipv6")]),
      address: Type.String(),
      port: Type.Number(),
      exposed: Type.Boolean(),
      pid: Type.Union([Type.Number(), Type.Null()]),
      process: nullableString,
      service: nullableString,
      required: Type.Optional(Type.Boolean()),
      sensitive: Type.Optional(Type.Boolean()),
      reachable: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    }),
  ),
  totalCount: Type.Number(),
  exposedCount: Type.Number(),
  source: Type.Union([Type.Literal("ss"), Type.Literal("procfs")]),
  scanned: Type.Boolean(),
  reachabilityProbed: Type.Optional(Type.Boolean()),
  reachableCount: Type.Optional(Type.Number()),
});

export const ServerInstallSessionInputSchema = Type.Object(
  {
    sessionId: Type.Optional(Type.String({ minLength: 1 })),
    serverId: Type.Optional(ResourceIdSchema),
  },
  { additionalProperties: false },
);
export type ServerInstallSessionInput = Static<typeof ServerInstallSessionInputSchema>;
export const ServerInstallResponseInputSchema = Type.Object(
  {
    sessionId: Type.Optional(Type.String({ minLength: 1 })),
    action: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
export type ServerInstallResponseInput = Static<typeof ServerInstallResponseInputSchema>;
export const ServerInstallSessionSchema = Type.Union([
  Type.Object({ active: Type.Literal(false) }),
  Type.Object({
    active: Type.Literal(true),
    sessionId: Type.String(),
    serverId: Type.String(),
    status: Type.Union([
      Type.Literal("running"),
      Type.Literal("completed"),
      Type.Literal("failed"),
    ]),
    components: Type.Array(
      Type.Object({
        name: Type.String(),
        label: Type.String(),
        status: Type.Union([
          Type.Literal("pending"),
          Type.Literal("installing"),
          Type.Literal("installed"),
          Type.Literal("failed"),
        ]),
        error: Type.Optional(Type.String()),
      }),
    ),
    startedAt: Type.Number(),
    finishedAt: Type.Optional(Type.Number()),
  }),
]);
export type ServerInstallSession = Static<typeof ServerInstallSessionSchema>;
export const ServerInstallSessionSchemas = {
  getInstallSession: {
    action: "read",
    input: ServerInstallSessionInputSchema,
    optionalInput: true,
    output: ServerInstallSessionSchema,
  },
  respondToInstall: {
    action: "admin",
    input: ServerInstallResponseInputSchema,
    output: Type.Object({ ok: Type.Literal(true) }),
  },
} as const satisfies Record<string, ResourceOperationSchema>;

export const ServerCollectionSchemas = {
  ...ServerClusterCollectionSchemas,
  ...NetworkCollectionSchemas,
  ...ComputeClusterCollectionSchemas,
  ...ClusterRuntimeCollectionSchemas,
  ...ClusterStorageCollectionSchemas,
  listAllContainers: { action: "read", output: Type.Array(ServerContainerGroupSchema) },
  scanAllContainers: { action: "write", output: Type.Array(ServerContainerGroupSchema) },
  containersBehind: {
    action: "read",
    output: Type.Object({ servers: Type.Number(), components: Type.Number() }),
  },
  containerIssues: { action: "read", output: ServerContainerIssuesSchema },
  applyingContainers: { action: "read", output: ApplyingServerContainersSchema },
  applyAllContainers: {
    action: "write",
    input: ApplyAllServerContainersInputSchema,
    optionalInput: true,
    output: ApplyAllServerContainersResultSchema,
  },
  list: { action: "read", scope: "list", output: Type.Array(ServerDetailSchema) },
  buildServers: { action: "read", scope: "list", output: Type.Object({
    canRegister: Type.Boolean(),
    servers: Type.Array(Type.Object({ server: ServerSchema, canUse: Type.Boolean(), canManage: Type.Boolean() })),
  }) },
  destinations: { action: "read", scope: "list", output: Type.Object({ servers: Type.Array(ServerDetailSchema) }) },
  create: { action: "write", input: CreateServerInputSchema, output: ServerSchema },
  createManaged: { action: "admin", input: CreateManagedServerInputSchema, output: CloudWorkspaceSchema },
  availableManaged: { action: "admin", scope: "list", output: Type.Object({ servers: Type.Array(ServerDetailSchema) }) },
  connectManaged: { action: "admin", input: Type.Object({ serverId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" }) }, { additionalProperties: false }), output: CloudWorkspaceSchema },
  testConnection: {
    action: "write",
    input: SshServerInputSchema,
    output: ServerConnectionTestResultSchema,
  },
} as const satisfies Record<string, ResourceOperationSchema>;
export const ServerResourceSchemas = {
  getFirewall: { action: "read", output: Type.Object({
    revision: Type.Integer({ minimum: 0 }), edgeSeparated: Type.Boolean(),
    private: ingressGroup, edge: ingressGroup, publicTcp: ingressGroup,
  }) },
  getEdgePages: { action: "read", output: Type.Object({ config: EdgePagesSchema }) },
  updateEdgePages: { action: "admin", input: EdgePagesSchema, output: Type.Object({ config: EdgePagesSchema }) },
  ...ServerSecuritySchemas,
  ...ManagedServerResourceSchemas,
  usage: { action: "read", output: CloudWorkspaceUsageSchema },
  usageConsumers: { action: "read", input: ServerUsageConsumersInput, output: ServerUsageConsumersSchema },
  usageHistory: {
    action: "read",
    input: Type.Pick(AnalyticsRangeSchema, ["from", "to"], { additionalProperties: false }),
    optionalInput: true,
    output: ServerUsageHistorySchema,
  },
  getNetworkSettings: {
    action: "read",
    input: Type.Object({ details: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
    optionalInput: true,
    output: ServerNetworkSettingsSchema,
  },
  updateNetworkSettings: {
    action: "admin",
    input: Type.Object({
      internetAccess: Type.Boolean(),
      expectedInternetAccess: Type.Boolean(),
      egress: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253, pattern: "^[^\\s/\\\\:@?#\\x00]+$" }), { minItems: 1, maxItems: 50 })),
      expectedRevision: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
      confirm: Type.Literal(true),
    }, { additionalProperties: false }),
    output: ServerNetworkSettingsSchema,
  },
  ensure: { action: "write", output: CloudWorkspaceSchema },
  previewResize: { action: "read", output: CloudWorkspaceResizePreviewSchema },
  resize: { action: "admin", input: ResizeManagedServerInputSchema, output: CloudWorkspaceSchema },
  retry: { action: "admin", output: CloudWorkspaceSchema },
  removeManaged: { action: "admin", input: RemoveManagedServerInputSchema, output: CloudWorkspaceSchema },
  infrastructure: { action: "read", output: ServerInfrastructureSchema },
  inspectSwarm: { action: "admin", input: SwarmInspectionInputSchema, optionalInput: true, output: SwarmInspectionSchema },
  connectSwarm: { action: "admin", input: ConnectSwarmInputSchema, output: ComputeClusterSchema },
  inspectNetwork: { action: "admin", output: NetworkHostObservationSchema },
  githubStatus: {
    action: "read",
    output: Type.Object({
      mode: Type.Union([Type.String(), Type.Null()]),
      connected: Type.Boolean(),
      deployKeyCount: Type.Integer(),
      tokenSource: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      tokenLogin: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      serverKeyPublic: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      deployKeys: Type.Optional(
        Type.Array(
          Type.Object({ owner: Type.String(), repo: Type.String(), createdAt: Type.String() }),
        ),
      ),
    }),
  },
  connectGitHub: {
    action: "write",
    output: Type.Object({
      userCode: Type.String(),
      verificationUri: Type.String(),
      expiresIn: Type.Number(),
      interval: Type.Number(),
    }),
  },
  pollGitHubConnection: {
    action: "read",
    output: Type.Union([
      Type.Null(),
      Type.Object({
        status: Type.Union([
          Type.Literal("waiting"),
          Type.Literal("complete"),
          Type.Literal("error"),
        ]),
        error: Type.Optional(Type.String()),
      }),
    ]),
  },
  setGitHubToken: {
    action: "write",
    input: Type.Object({ token: Type.String({ minLength: 1, maxLength: 4096 }) }),
    output: Type.Object({ login: Type.String() }),
  },
  generateGitHubKey: { action: "write", output: Type.Object({ publicKey: Type.String() }) },
  useGitHubDeployKeys: { action: "write", output: Type.Object({ ok: Type.Literal(true) }) },
  disconnectGitHub: { action: "write", output: Type.Object({ ok: Type.Literal(true) }) },
  listTunnels: { action: "read", output: Type.Array(ServerTunnelSchema) },
  saveTunnel: { action: "write", input: SaveServerTunnelInputSchema, output: ServerTunnelSchema },
  startTunnel: {
    action: "write",
    input: ServerTunnelInputSchema,
    output: StartServerTunnelResultSchema,
  },
  stopTunnel: { action: "write", input: ServerTunnelInputSchema, output: ServerTunnelSchema },
  removeTunnel: {
    action: "write",
    input: ServerTunnelInputSchema,
    output: Type.Object({ ok: Type.Literal(true) }),
  },
  listContainers: { action: "read", output: Type.Array(ServerContainerStatusSchema) },
  scanContainers: {
    action: "write",
    output: Type.Object({
      ok: Type.Literal(true),
      containers: Type.Array(ServerContainerViewSchema),
    }),
  },
  containerApplySession: {
    action: "read",
    input: ServerContainerInputSchema,
    output: ServerContainerApplySessionSchema,
  },
  get: { action: "read", output: ServerDetailSchema },
  designateBuildServer: { action: "admin", output: ServerSchema },
  buildServerStatus: { action: "read", output: BuildServerStatusSchema },
  reachability: { action: "read", output: ServerReachabilitySchema },
  update: { action: "write", input: UpdateServerInputSchema, output: ServerSchema },
  deletionPreview: { action: "read", output: ServerDeletionPreviewSchema },
  remove: {
    action: "admin",
    input: RemoveServerInputSchema,
    optionalInput: true,
    output: RemoveServerResultSchema,
  },
  exec: { action: "admin", input: AgentExecBody, output: AgentExecResultSchema },
  listModules: { action: "read", output: Type.Array(ServerModuleStatusSchema) },
  scanModules: {
    action: "write",
    output: Type.Object({ ok: Type.Literal(true), modules: Type.Array(ServerModuleViewSchema) }),
  },
  applyModule: {
    action: "write",
    input: Type.Object({ module: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    output: ServerModuleApplySchema,
  },
  getRateLimit: { action: "read", output: Type.Object({ config: ServerRateLimitSchema }) },
  updateRateLimit: {
    action: "admin",
    input: UpdateServerRateLimitSchema,
    output: Type.Object({ success: Type.Literal(true), config: ServerRateLimitSchema }),
  },
  check: {
    action: "admin",
    input: CheckServerInputSchema,
    optionalInput: true,
    output: CheckServerResultSchema,
  },
  installComponent: {
    action: "admin",
    input: ServerComponentInputSchema,
    output: ServerComponentResultSchema,
  },
  removeComponent: {
    action: "admin",
    input: ServerComponentInputSchema,
    output: ServerComponentResultSchema,
  },
  scanPorts: { action: "read", output: ServerPortScanSchema },
} as const satisfies Record<string, ResourceOperationSchema>;
export interface ServerOperations
  extends
    ScopedOperations<typeof ServerCollectionSchemas>,
    ResourceOperations<typeof ServerResourceSchemas> {
  clusterRuntimeEvents(
    id: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  clusterStorageEvents(
    id: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  managedNetworkPreparationEvents(
    id: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  managedNetworkOperationEvents(
    id: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  clusterEvents(options?: { signal?: AbortSignal }): AsyncIterable<DeploymentEvent>;
  applyContainer(
    id: string,
    input: ApplyServerContainerInput,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  containerApplyEvents(
    id: string,
    input: ServerContainerInput,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  getInstallSession(input?: ServerInstallSessionInput): Promise<ServerInstallSession>;
  respondToInstall(input: ServerInstallResponseInput): Promise<{ ok: true }>;
  installComponents(
    id: string,
    input: InstallServerComponentsInput,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  installEvents(
    input?: ServerInstallSessionInput,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DeploymentEvent>;
  securityRunEvents(id: string, runId: string, options?: { signal?: AbortSignal }): AsyncIterable<DeploymentEvent>;
  monitor(id: string, options?: ServerMonitorOptions): AsyncIterable<DeploymentEvent>;
}
