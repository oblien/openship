import { CloudflareReleaseDestinationSchema } from "./compute/cloudflare/release";
import { DnsReplacementReview } from "./dns-inputs";
import { EnvPhasesSchema } from "./environment-scope";
/**
 * Deployment validation schemas - Shared TypeBox operation contracts.
 */

import { DEPLOY_TARGETS, DOCKER_BUILD_STAGE_NAME } from "@repo/core";
import { ComposeRevisionSchema } from "./compose-review";
import { DeploymentHostname, HostingDomainInput } from "./hosting-domains";

import { Type, type Static } from "@sinclair/typebox";
import { OwnerRepoParams } from "./github-inputs";
import { CreateDeploymentSchema } from "./deployments";
import { CloudResourceTierEnum, MonorepoSubAppFieldsSchema, NO_TRAVERSAL_PATTERN } from "./project-inputs";
import { SourceScanOptionsSchema } from "./env-reveal";
import { ListDeploymentsSchema } from "./deployment-resources";
import { WorkloadReplicaCountSchema } from "./workload-scaling";

// ─── Route params ────────────────────────────────────────────────────────────

export const DeploymentIdParam = Type.Object({
  id: Type.String({ minLength: 1 }),
});

// ─── Query params ────────────────────────────────────────────────────────────

export const ListDeploymentsQuery = ListDeploymentsSchema;

// ─── Request bodies ──────────────────────────────────────────────────────────

export const TriggerDeployBody = CreateDeploymentSchema;

/** Public endpoint (domain/route) as sent by the deploy wizard. */
export const PublicEndpointInput = Type.Object({
  port: Type.Optional(Type.String()),
  targetPath: Type.Optional(Type.String()),
  domain: Type.Optional(Type.String()),
  customDomain: Type.Optional(Type.String()),
  domainType: Type.Optional(Type.Union([Type.Literal("free"), Type.Literal("custom")])),
  /** Canonical redirect to another hostname of the same project instead of serving
   *  (validated by lib/domain-redirect.ts). Declared here because the deploy sends
   *  the endpoint list back and an omitted redirect CLEARS the stored one — a
   *  field the schema doesn't name is a field a deploy can silently drop. */
  redirectTo: Type.Optional(Type.String()),
  redirectStatus: Type.Optional(
    Type.Union([Type.Literal(301), Type.Literal(302), Type.Literal(307), Type.Literal(308)]),
  ),
});

export const ComposeBuildTargetSchema = Type.Union([
  Type.String({ pattern: DOCKER_BUILD_STAGE_NAME.source }),
  Type.Null(),
]);

/**
 * A service in a compose / multi-service deploy, as sent on the wire. This is a
 * subset of the pipeline's `DeployableService` (its extra compose-parser and
 * monorepo fields are all optional), so `Static<typeof BuildServiceInput>` is
 * structurally assignable to `DeployableService` where requestBuildAccess
 * consumes `services` — without depending on the compose parser type.
 */
export const BuildServiceInput = Type.Object({
  name: Type.String(),
  image: Type.Optional(Type.String()),
  build: Type.Optional(Type.String()),
  dockerfile: Type.Optional(Type.String()),
  buildArgs: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
  ports: Type.Array(Type.String()),
  dependsOn: Type.Array(Type.String()),
  environment: Type.Record(Type.String(), Type.String()),
  volumes: Type.Array(Type.String()),
  command: Type.Optional(Type.String()),
  // #332: the string above is a lossy join for a list command, so it was not
  // possible to express `["sh","-c","a && b"]` on this route at all — and these
  // entries are persisted (requestBuildAccess → syncFromCompose), so a client
  // replaying its service list re-split the stored argv. The repo now keeps an
  // unchanged string from disturbing argv; this lets a client be explicit.
  commandArgv: Type.Optional(Type.Array(Type.String())),
  restart: Type.Optional(Type.String()),
  replicas: Type.Optional(WorkloadReplicaCountSchema),
  // Names-only raw-parser provenance. Other advanced keys are accepted at
  // runtime so the deploy snapshot can continue carrying
  // healthchecks/resources/etc.; image-expression provenance is deliberately
  // server-owned and reattached from the canonical source/row in build.service.
  advanced: Type.Optional(
    Type.Object(
      {
        buildTarget: Type.Optional(ComposeBuildTargetSchema),
        buildArgTemplateKeys: Type.Optional(
          Type.Array(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" })),
        ),
      },
      { additionalProperties: true },
    ),
  ),
  exposed: Type.Optional(Type.Boolean()),
  exposedPort: Type.Optional(Type.String()),
  domain: Type.Optional(Type.String()),
  customDomain: Type.Optional(Type.String()),
  domainType: Type.Optional(Type.Union([Type.Literal("free"), Type.Literal("custom")])),
  // Additional public routes beyond the primary (multi-port service, e.g.
  // Convex's API 3210 + HTTP actions 3211). Entry[0] mirrors the primary above.
  publicEndpoints: Type.Optional(Type.Array(PublicEndpointInput)),
  // Source-built (monorepo) sub-app fields — optional, mirror MonorepoSubAppFields.
  kind: Type.Optional(Type.Union([Type.Literal("compose"), Type.Literal("monorepo")])),
  enabled: Type.Optional(Type.Boolean()),
  rootDirectory: Type.Optional(Type.String({ pattern: NO_TRAVERSAL_PATTERN })),
  installCommand: Type.Optional(Type.String()),
  runtimeInstallCommand: MonorepoSubAppFieldsSchema.runtimeInstallCommand,
  buildCommand: Type.Optional(Type.String()),
  startCommand: Type.Optional(Type.String()),
  outputDirectory: Type.Optional(Type.String()),
  framework: Type.Optional(Type.String()),
  packageManager: Type.Optional(Type.String()),
  buildImage: Type.Optional(Type.String()),
});

export type DeploymentHostingDomain = Static<typeof DeploymentHostname>;

/**
 * Single source of truth for POST /deployments/build/access. `BuildAccessInput`
 * (build.service.ts) is derived from this via `Static<>`, and the MCP tool emits
 * it as the body param schema — one definition, no drift. The controller reads
 * it with `c.req.json<BuildAccessInput>()`; field types mirror the old interface
 * exactly so it's a drop-in. Kept strict (no additionalProperties) so the type
 * doesn't gain an index signature.
 */
export const BuildAccessBody = Type.Object({
  projectId: Type.String({ description: "Target project id (from projects/ensure). Required." }),
  /** Accepted for clients that submit a single alias. */
  hostingDomain: Type.Optional(DeploymentHostname),
  workerChange: Type.Optional(
    Type.Object(
      {
        activeId: Type.String({ minLength: 1, maxLength: 128 }),
        secretActions: Type.Optional(
          Type.Array(
            Type.Object(
              {
                name: Type.String({ minLength: 1, maxLength: 256 }),
                action: Type.Union([Type.Literal("manage"), Type.Literal("remove")]),
              },
              { additionalProperties: false },
            ),
            { minItems: 1, maxItems: 256 },
          ),
        ),
        previous: CloudflareReleaseDestinationSchema,
        next: CloudflareReleaseDestinationSchema,
      },
      { additionalProperties: false },
    ),
  ),
  hostingDomains: Type.Optional(Type.Array(DeploymentHostname, { maxItems: 100 })),
  routingDns: Type.Optional(Type.Array(Type.Object({
    hostname: HostingDomainInput.properties.hostname,
    replacement: Type.Optional(DnsReplacementReview),
    credentialId: Type.String({ minLength: 1, maxLength: 128 }),
  }, { additionalProperties: false }), { maxItems: 64 })),
  composeRevision: Type.Optional(ComposeRevisionSchema),
  uploadSessionId: Type.Optional(
    Type.String({
      description: "Folder-upload session id — deploys the uploaded source instead of git.",
    }),
  ),
  branch: Type.Optional(Type.String({ description: "Git branch (git-source projects)." })),
  environment: Type.Optional(
    Type.String({ description: "Variable set within the target project (default production). Non-production values require a non-production project; projectId selects the runtime." }),
  ),
  envVars: Type.Optional(
    Type.Record(Type.String(), Type.String(), { description: "Project environment variables. Each key defaults to build and runtime." }),
  ),
  envPhases: Type.Optional(EnvPhasesSchema),
  sourceEnvKeys: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
      maxItems: 100,
      description:
        "Root .env keys explicitly selected for trusted server-side import; values never cross the browser boundary.",
    }),
  ),
  publicEndpoints: Type.Optional(
    Type.Array(PublicEndpointInput, {
      description: "Domains/routes; omit to auto-derive a free subdomain from the project slug.",
    }),
  ),
  buildStrategy: Type.Optional(
    Type.Union([Type.Literal("server"), Type.Literal("local")], {
      description: "Where the build runs.",
    }),
  ),
  deployTarget: Type.Optional(
    Type.Union(DEPLOY_TARGETS.map((target) => Type.Literal(target)), {
      description: "Usually omit for folder uploads — the upload session mode decides.",
    }),
  ),
  serverId: Type.Optional(
    Type.String({ description: "Target server id when deployTarget='server'." }),
  ),
  runtimeMode: Type.Optional(Type.Union([Type.Literal("bare"), Type.Literal("docker")])),
  serviceDeploymentMode: Type.Optional(
    Type.Union([Type.Literal("services"), Type.Literal("single")]),
  ),
  services: Type.Optional(
    Type.Array(BuildServiceInput, {
      description: "Compose / multi-service definitions (services mode).",
    }),
  ),
  serviceIds: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Subset of service ids to (re)build; every other service carries forward on its existing container, untouched. Omit to build the whole stack (first deploy). Use this on a scoped redeploy so stateful services (MySQL/Redis/Qdrant) are NOT recreated for an unrelated code change.",
    }),
  ),
  refreshServiceIds: Type.Optional(
    Type.Array(Type.String(), {
      description: "Subset of serviceIds to recreate WITHOUT rebuilding (env-only refresh).",
    }),
  ),
  cloudResourceTier: Type.Optional(CloudResourceTierEnum({
    description: "Container limits inside the selected managed server. Unlimited uses its available capacity; it does not resize the server.",
  })),
  cloudResourceCustom: Type.Optional(
    Type.Object(
      { cpuCores: Type.Number(), memoryMb: Type.Number(), diskMb: Type.Number() },
      { description: "CPU/RAM/disk when cloudResourceTier='custom'." },
    ),
  ),
  cloneStrategy: Type.Optional(Type.Union([Type.Literal("api-host"), Type.Literal("server")])),
});

// POST /prepare — detect stack/build config before deploying. All optional:
// the controller resolves source from (owner,repo) vs path and enforces the
// conditional requireds (owner+repo for github, path for local).
export const PrepareDeployBody = Type.Object({
  projectId: Type.Optional(Type.String({ minLength: 1, maxLength: 200,
    description: "Review source changes for this existing project. Merges saved service settings into the preview and returns composeRevision; does not persist changes. Saved secrets remain masked.",
  })),
  serverId: Type.Optional(Type.String({ minLength: 1, maxLength: 200,
    description: "Deployment server whose stored GitHub token may be used for repository reads (self-hosted only). Defaults to this organization's local server, or its only writable connected server with a stored token. Select explicitly when several servers qualify.",
  })),
  rootDirectory: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      pattern: "^(?!/)(?![A-Za-z]:)(?!.*\\\\)(?!.*(?:^|/)\\.\\.(?:/|$)).*$",
      description:
        "Inspect this repository-relative app folder explicitly; use . for the repository root.",
    }),
  ),
  ...SourceScanOptionsSchema.properties,
  source: Type.Optional(
    Type.Union([Type.Literal("git"), Type.Literal("github"), Type.Literal("local")], {
      description: "Source kind; inferred from owner/repo vs path when omitted.",
    }),
  ),
  provider: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  owner: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: "Repository namespace, including nested groups." })),
  repo: Type.Optional(Type.String({ ...OwnerRepoParams.properties.repo, description: "Repository name." })),
  branch: Type.Optional(Type.String({ description: "Git branch." })),
  path: Type.Optional(
    Type.String({ description: "Local filesystem path (local source; self-hosted only)." }),
  ),
  composePath: Type.Optional(
    Type.String({
      maxLength: 300,
      description:
        'Where the compose file lives when it is not at the auto-detected root — the file itself ("deploy/stack.yml", which also covers non-standard filenames) or the directory holding it ("deploy/docker-compose"). Detects the project as a compose/services deploy; errors when no compose file is there.',
    }),
  ),
  env: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "Env already configured for this deploy. Compose interpolation resolves against these on top of the repo .env, so a file declaring ${VAR:?...} scans once the user has supplied VAR.",
    }),
  ),
});

// POST /:id/build/respond — answer a build gate/prompt.
export const BuildRespondBody = Type.Object({
  action: Type.String({ description: "The gate response (e.g. approve / continue / cancel)." }),
});

// ─── Inferred types ──────────────────────────────────────────────────────────

export type TDeploymentIdParam = Static<typeof DeploymentIdParam>;
export type TListDeploymentsQuery = Static<typeof ListDeploymentsQuery>;
export type TTriggerDeployBody = Static<typeof TriggerDeployBody>;
export type TBuildAccessBody = Static<typeof BuildAccessBody>;
