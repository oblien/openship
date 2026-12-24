import type { BuildConfig, ResourceConfig } from "@repo/adapters";
import type { Deployment, Project } from "@repo/db";
import type { DeployableService } from "../../lib/deployable-service";
import { env } from "../../config/env";
import { compileProjectRoutingFields } from "../../lib/project-routing-fields";
import type { BuildStrategy } from "@repo/core";
import { AppError } from "@repo/core";
import { getFolderSession, matchesUploadDestination } from "../projects/folder/session-store";

export interface BuildConfigSnapshotLike {
  repoUrl: string;
  branch: string;
  framework: string;
  buildImage: string;
  runtimeVersion?: string;
  runtimeImageOverride?: boolean;
  runtimeImage: string;
  packageManager: string;
  installCommand: string;
  runtimeInstallCommand?: string;
  composeServices?: DeployableService[];
  buildCommand: string;
  outputDirectory: string;
  productionPaths: string[];
  rootDirectory: string;
  /** The declared compose file or folder, repository-relative; see composeBuildDirectory. */
  composePath?: string;
  port: number;
  startCommand: string;
  hasServer: boolean;
  hasBuild: boolean;
  localPath?: string;
  uploadSessionId?: string;
  releaseVersion?: string;
  uploadedArtifact?: { digest: string };
  serverId?: string;
  buildStrategy?: BuildStrategy;
  /** ONE-TIME image handover (migration cutover): serviceName → an already-present
   *  image ref (a transferred / running container's image). A service listed here
   *  is deployed from that image with NO build and NO pull — the build step seeds
   *  it straight into `imageRefs`. Only set on the migration's first deploy (the
   *  snapshot is per-deployment), so a later Redeploy has no handover and rebuilds/
   *  pulls natively. This is how migration hands its images to the native pipeline
   *  instead of forking a second deploy path. */
  handoverImages?: Record<string, string>;
  /** This deployment must refresh registry-backed images even when their
   * mutable tag already exists on the target daemon. */
  forcePullImages?: boolean;
  /** Services selected for this deployment. Absent means the whole project. */
  targetServiceIds?: string[];
  /** Selected services that reuse their current artifact for an env-only refresh. */
  refreshServiceIds?: string[];
  /** Treat targetServiceIds as an exact exclusion boundary. */
  strictServiceScope?: boolean;
  /** Targets came from changed-path routing; unchanged image-only targets
   *  keep running instead of being recreated (#2115). */
  keepUnchangedTargets?: boolean;
}

export interface BuildConfigFactoryOptions {
  project: Project;
  dep: Deployment;
  snapshot: BuildConfigSnapshotLike;
  sessionId: string;
  envVars: Record<string, string>;
  resources: ResourceConfig;
  gitToken?: string;
  /** Desktop-only: remote credential-helper script path (deploy relay fallback). */
  gitCredentialHelperPath?: string;
  overrides?: Partial<BuildConfig>;
}

export function createBuildConfig(opts: BuildConfigFactoryOptions): BuildConfig {
  const {
    project,
    dep,
    snapshot,
    sessionId,
    envVars,
    resources,
    gitToken,
    gitCredentialHelperPath,
    overrides,
  } = opts;

  return {
    sessionId,
    projectId: project.id,
    slug: project.slug ?? undefined,
    repoUrl: snapshot.repoUrl,
    branch: dep.branch,
    commitSha: dep.commitSha ?? undefined,
    localPath: env.CLOUD_MODE ? undefined : snapshot.localPath,
    ...(env.CLOUD_MODE && snapshot.localPath ? {
      sourceTransfer: async (executor, directory, onLog) => {
        const source = snapshot.uploadSessionId ? getFolderSession(snapshot.uploadSessionId) : undefined;
        if (!source?.uploaded || source.uploading || source.orgId !== project.organizationId ||
            source.projectId !== project.id || !matchesUploadDestination(source, project, snapshot.serverId) ||
            source.stagingDir !== snapshot.localPath) {
          throw new AppError("This deployment's uploaded source is unavailable. Upload the folder again.", 409, "SOURCE_UPLOAD_UNAVAILABLE");
        }
        await executor.transferIn(source.stagingDir!, directory, onLog);
      },
    } : {}),
    buildStrategy: snapshot.buildStrategy,
    stack: snapshot.framework,
    buildImage: snapshot.buildImage,
    runtimeVersion: snapshot.runtimeVersion,
    runtimeImageOverride: snapshot.runtimeImageOverride,
    runtimeImage: snapshot.runtimeImage,
    packageManager: snapshot.packageManager,
    installCommand: snapshot.hasBuild ? snapshot.installCommand : "",
    runtimeInstallCommand: snapshot.runtimeInstallCommand,
    workspacePrepareCommand: project.workspacePrepareCommand?.trim() || undefined,
    buildCommand: snapshot.hasBuild ? snapshot.buildCommand : "",
    outputDirectory: snapshot.outputDirectory,
    port: snapshot.port,
    startCommand: snapshot.startCommand,
    productionPaths: snapshot.productionPaths,
    rootDirectory: snapshot.rootDirectory,
    hasServer: snapshot.hasServer,
    spaFallback: compileProjectRoutingFields(project.routingConfig).spaFallback,
    envVars,
    resources,
    gitToken,
    gitCredentialHelperPath,
    ...overrides,
    // Derive trust from the registered host source, never from a saved flag,
    // repository metadata in an upload or a directory copied for a build.
    trustedGitRoot: !env.CLOUD_MODE && project.localPath && project.localPath === snapshot.localPath &&
      !snapshot.uploadSessionId && !snapshot.releaseVersion && !snapshot.uploadedArtifact
      ? project.localPath : undefined,
    // Run intent is shared by generated, Dockerfile and monorepo builds. A
    // rollback replays its sources/artifacts without inheriting old pull hints.
    refreshBaseImages: dep.trigger !== "rollback" &&
      (snapshot.forcePullImages === true || dep.trigger === "update"),
  };
}

export function createDockerfileBuildConfig(opts: BuildConfigFactoryOptions): BuildConfig {
  return createBuildConfig({
    ...opts,
    overrides: {
      ...opts.overrides,
      stack: "docker",
      buildStrategy: "server",
      installCommand: "",
      runtimeInstallCommand: undefined,
      buildCommand: "",
      outputDirectory: "",
      startCommand: "",
      productionPaths: [],
    },
  });
}

/**
 * Build config for a monorepo sub-app built from source (no Dockerfile in the
 * repo). The runtime's generated-Dockerfile branch fires when:
 *   1. stack !== "docker"   (we pass the sub-app's framework instead)
 *   2. No Dockerfile exists at the resolved root directory
 *
 * Under those conditions the runtime synthesizes a Dockerfile from
 * installCommand + buildCommand + startCommand + outputDirectory +
 * productionPaths, identical to how the single-app source pipeline builds.
 *
 * Unlike `createDockerfileBuildConfig`, this factory PRESERVES install/build/
 * start/output fields from `overrides` (or the snapshot) - those are exactly
 * what the runtime consumes to generate the Dockerfile.
 */
export function createMonorepoSourceBuildConfig(opts: BuildConfigFactoryOptions): BuildConfig {
  return createBuildConfig({
    ...opts,
    overrides: {
      buildStrategy: "server",
      hasServer: true,
      ...opts.overrides,
      // EXPLICIT undefined. The runtime's generated-Dockerfile branch fires
      // only when dockerfilePath is null/undefined AND the resolved root
      // has no Dockerfile file. If a caller ever spreads in an override
      // block that accidentally sets dockerfilePath, the synthesized-
      // Dockerfile path would silently disappear and we'd fall to "no
      // Dockerfile found" errors. Pinning it last guarantees the contract.
      dockerfilePath: undefined,
      // Same reason, same shape: a generated recipe COPYs from the SOURCE ROOT, so a
      // narrowed docker build context can never satisfy it — the runtime refuses that
      // combination outright. A `build` value can legally sit on a monorepo row (the
      // services API writes it for either kind), so pin it here rather than trusting
      // every caller to omit it.
      buildContextDirectory: undefined,
    },
  });
}
