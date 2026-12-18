import { Type, type Static } from "@sinclair/typebox";
import { WorkerEventsSchema } from "./compute/cloudflare/events";
import { Value } from "@sinclair/typebox/value";
import { BuildServiceInput } from "./deployment-inputs";
import { EnsureProjectBody, FolderSessionBody } from "./project-inputs";
import { EnvRevealKeysSchema, type SourceScanOptions } from "./env-reveal";

export type CodeSource = { type: "dotnet-zip"; path: string; entry?: string } | { type: "directory"; path: string } | { type: "files"; files: Readonly<Record<string, string | Uint8Array>> };
export interface StageSourceInput { source: CodeSource; projectId?: string; serverId?: string; name?: string; stack?: string; packageManager?: string }

/** Small UTF-8 source trees can travel over JSON, including authenticated MCP. */
export const MAX_SOURCE_FILES_BODY_BYTES = 4_000_000;
export const SourceFilesBody = Type.Object({
  ...FolderSessionBody.properties,
  files: Type.Record(Type.String(), Type.String(), {
    minProperties: 1,
    maxProperties: 10_000,
    description: "Relative POSIX file paths mapped to UTF-8 contents. The complete JSON body must fit within 4MB. Use the archive upload for larger trees or binary files.",
  }),
}, { additionalProperties: false });
export const StagedSourceSchema = Type.Object({
  serverId: Type.Optional(Type.String()),
  workspaceId: Type.Optional(Type.String()),
  sessionId: Type.String({ minLength: 1 }), expiresAt: Type.Integer({ minimum: 0 }),
});
export const FolderSessionResultSchema = Type.Object({
  ...StagedSourceSchema.properties,
  upload: Type.Object({
    url: Type.String({ minLength: 1 }), absoluteUrl: Type.String({ minLength: 1 }),
    method: Type.Literal("POST"), headers: Type.Record(Type.String(), Type.String()),
    requiresAuth: Type.Boolean(), withCredentials: Type.Boolean(),
  }),
});
/** Only whitelisted deployment requirements. No raw configuration or variable values. */
const WorkerResourceSchema = Type.Object({
  kind: Type.Union((["D1", "KV", "R2", "Queue", "Consumer", "Durable Object", "Service", "Cron"] as const).map(k => Type.Literal(k))),
  binding: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
  id: Type.Optional(Type.String()),
  action: Type.Union([Type.Literal("create"), Type.Literal("reference"), Type.Literal("review")]),
}, { additionalProperties: false });
export const WorkerPlanSchema = Type.Object({
  file: Type.String(),
  error: Type.Optional(Type.Union([Type.Literal("ambiguous"), Type.Literal("invalid")])),
  environments: Type.Array(Type.Object({
    events: Type.Optional(WorkerEventsSchema),
    requiredSecrets: Type.Optional(Type.Array(Type.String())),
    bindings: Type.Optional(Type.Array(Type.Object({
      name: Type.String(),
      type: Type.Union([Type.Literal("plain_text"), Type.Literal("json"), Type.Literal("assets")]),
    }, { additionalProperties: false }))),
    environment: Type.String(),
    resources: Type.Array(WorkerResourceSchema),
    unsupported: Type.Array(Type.String()),
    conflicts: Type.Array(Type.String()),
    invalid: Type.Array(Type.String()),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type WorkerPlan = Static<typeof WorkerPlanSchema>;
export type WorkerResource = Static<typeof WorkerResourceSchema>;

export const SourceScanSchema = Type.Object(
  {
    workerPlan: Type.Optional(WorkerPlanSchema),
    serverId: Type.Optional(Type.String()),
    workspaceId: Type.Optional(Type.String()),
    name: Type.String(),
    stack: Type.String(),
    publishedApp: Type.Optional(Type.Object({ entry: Type.String(), runtime: Type.String(), digest: Type.String() })),
    projectType: Type.String(),
    packageManager: Type.String(),
    installCommand: Type.String(),
    buildCommand: Type.String(),
    startCommand: Type.String(),
    buildImage: Type.String(),
    outputDirectory: Type.String(),
    rootDirectory: Type.String(),
    port: Type.Optional(Type.Number()),
    productionPaths: Type.Optional(Type.Array(Type.String())),
    productionMode: Type.Optional(Type.String()),
    workloadType: Type.Optional(Type.String()),
    runtimeMode: Type.Optional(Type.String()),
    runtimeVersion: EnsureProjectBody.properties.runtimeVersion,
    runtimeImage: EnsureProjectBody.properties.runtimeImage,
    composePath: Type.Optional(Type.String()),
    volumes: EnsureProjectBody.properties.volumes,
    routing: EnsureProjectBody.properties.routingConfig,
    releaseCommands: EnsureProjectBody.properties.releaseCommands,
    roles: EnsureProjectBody.properties.roles,
    /** Detected suggestions only; never enabled by scanning a source. */
    rolePresets: EnsureProjectBody.properties.roles,
    services: Type.Optional(
      Type.Array(
        Type.Object(
          {
            ...BuildServiceInput.properties,
            commandArgv: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
          },
          { additionalProperties: true },
        ),
      ),
    ),
    monorepoWorkspace: EnsureProjectBody.properties.monorepoWorkspace,
    monorepoApps: EnsureProjectBody.properties.monorepoApps,
    configDiagnostics: Type.Optional(
      Type.Object({
        errors: Type.Array(Type.String()),
        warnings: Type.Array(Type.String()),
        wholeFile: Type.Optional(Type.Literal(true)),
      }),
    ),
  },
  { additionalProperties: true },
);
export type StagedSource = Static<typeof StagedSourceSchema>;
export type FolderSessionResult = Static<typeof FolderSessionResultSchema>;
export type SourceScan = Static<typeof SourceScanSchema>;
export const isStagedSource = (value: unknown): value is StagedSource => Value.Check(StagedSourceSchema, value);
export const isFolderSessionResult = (value: unknown): value is FolderSessionResult => Value.Check(FolderSessionResultSchema, value);
export const isSourceScan = (value: unknown): value is SourceScan => Value.Check(SourceScanSchema, value);
export const RevealSourceSchema = Type.Object({
  service: Type.String({ minLength: 1 }),
  keys: EnvRevealKeysSchema,
});
export interface SourceOperations {
  stage(input: StageSourceInput, options?: { signal?: AbortSignal; onStep?: (message: string) => void }): Promise<StagedSource>;
  open(input?: { dotnetZip?: { entry?: string }; projectId?: string; serverId?: string; name?: string; stack?: string; packageManager?: string }): Promise<FolderSessionResult>;
  scan(id: string, options?: SourceScanOptions): Promise<SourceScan>;
  reveal(id: string, input: Static<typeof RevealSourceSchema>): Promise<Record<string, string>>;
}
