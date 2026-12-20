import { AppError, managedDestination, NotFoundError, ValidationError } from "@repo/core";
import type { Project } from "@repo/db";
import type { UploadedArtifact } from "../../../artifacts/prepare";
import { env } from "../../config/env";
import type { ExecutionContext } from "../../../context";
import { matchesUploadDestination, ownedFolderSession, type FolderSession } from "../projects/folder/session-store";
import type { DeploymentConfigSnapshot } from "./build.service";

/** Use the same source authorization before saving settings and queueing a
 * build. The job rechecks the target when transferring the staged files. */
export function projectUploadSession(
  id: string | undefined,
  ctx: ExecutionContext | undefined,
  project: Project | null,
  serverId: string | undefined,
) {
  if (!id) return;
  const session = ctx && ownedFolderSession(id, ctx);
  if (!session || (session.projectId && session.projectId !== project?.id))
    throw new NotFoundError("Upload session");
  if (!session.uploaded || session.uploading || !session.stagingDir)
    throw new AppError("Finish uploading the folder before continuing.", 409, "SOURCE_UPLOAD_INCOMPLETE");
  if (env.CLOUD_MODE && (project
    ? !matchesUploadDestination(session, project, serverId)
    : serverId && serverId !== session.serverId))
    throw new AppError("This source was uploaded for another server. Upload it again for this project.", 409, "CLOUD_WORKSPACE_TARGET_CONFLICT");
  return session;
}

/** Selection and recipe are server-owned. An ambiguous ZIP is never a source folder. */
export function selectedArtifact(session: FolderSession) {
  if (!session.uploaded || session.artifacts?.length !== 1)
    throw new ValidationError("Upload the artifact and select an application before deploying.");
  return session.artifacts[0]!;
}

export function assertArtifactProject(project: Project) {
  if (project.gitProvider !== "upload" || project.framework !== "docker" || project.gitUrl ||
      project.localPath || project.workspaceId || project.clusterId || managedDestination(project))
    throw new ValidationError("Choose a new name or a Docker upload project.");
}

export function assertArtifactTarget(target: Pick<DeploymentConfigSnapshot,
  "deployTarget" | "runtimeMode" | "managedServer" | "managedWorkspaceId" | "clusterId"
> = {}) {
  if (env.CLOUD_MODE || env.DEPLOY_MODE === "cloud" || target.runtimeMode === "bare" ||
      target.managedServer || target.managedWorkspaceId || target.clusterId ||
      (target.deployTarget && !["local", "server"].includes(target.deployTarget)))
    throw new ValidationError("Artifact uploads require a self-hosted Linux Docker target.");
}

/** Both an admission and a fresh deploy of the active upload use the same Dockerfile path. */
export function applyUploadedArtifact(snapshot: DeploymentConfigSnapshot, app: UploadedArtifact, localPath?: string) {
  assertArtifactTarget(snapshot);
  if (!localPath || snapshot.releaseImageRef)
    throw new ValidationError("Choose a self-hosted Docker upload project.");
  Object.assign(snapshot, {
    uploadedArtifact: app, localPath, framework: "docker", source: "upload", build: "dockerfile",
    workload: "web", runtimeMode: "docker", hasServer: true, hasBuild: false,
    startCommand: "", installCommand: "", buildCommand: "", rootDirectory: ".", repoUrl: "",
  } satisfies Partial<DeploymentConfigSnapshot>);
}
