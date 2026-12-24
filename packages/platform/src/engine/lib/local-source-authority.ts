import { isProjectReleasePath } from "./release-cache";
import { isPublishContext } from "../../publish-store";
import type { ExecutionContext } from "../../context";
import { assertNativeSourcePath } from "../native/source-policy";
import { instanceAuthorization } from "./instance-authorization";

/**
 * Reading a server-side local path exposes host files. Native applications
 * confine those paths to configured sourceRoots, but a self-hosted HTTP caller
 * has no equivalent boundary, so file contents require instance authority.
 * Compose interpolation can copy values into metadata before projection,
 * so even a scan that omits environment values reads source contents.
 */
export async function assertLocalSourceContentAccess(ctx: ExecutionContext): Promise<void> {
  if (process.env.OPENSHIP_NATIVE !== "true") await instanceAuthorization.assert(ctx);
}

/** Authorize a host directory before persisting it or deploying a saved source.
 * Upload sessions and resolved releases supply their own source capabilities. */
export async function assertProjectSourceAccess(
  ctx: ExecutionContext,
  project: { id?: string; localPath?: string | null },
  snapshot?: {
    localPath?: string;
    uploadSessionId?: string;
    releaseVersion?: string;
    uploadedArtifact?: { digest: string };
  } | null,
): Promise<void> {
  const retained = project.id && snapshot?.localPath && snapshot.uploadedArtifact &&
    isPublishContext(project.id, snapshot.localPath, snapshot.uploadedArtifact.digest);
  const release = project.id && snapshot?.localPath && snapshot.releaseVersion &&
    isProjectReleasePath(project.id, snapshot.releaseVersion, snapshot.localPath);
  const saved = snapshot?.uploadSessionId || release || retained ? undefined : snapshot?.localPath;
  if (!project.localPath && !saved) return;
  await assertLocalSourceContentAccess(ctx);
  if (process.env.OPENSHIP_NATIVE === "true") {
    if (project.localPath) await assertNativeSourcePath(project.localPath);
    if (saved && saved !== project.localPath) await assertNativeSourcePath(saved);
  }
}
