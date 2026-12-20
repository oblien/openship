/** Authenticated folder uploads, scanned without executing code and transferred to the selected server. */

import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { AppError } from "@repo/core";
import { repos } from "@repo/db";
import type { FolderSessionInput, FolderSessionResult } from "@repo/contracts";
import type { ExecutionContext } from "../../../../context";
import { authorization } from "../../../lib/authorization";
import { resolveCloudProjectServer, workspaceForServer } from "../../../lib/cloud-workspace-scope";
import { env } from "../../../config/env";
import { resolveApiPublicUrl } from "../../../lib/public-url";
import {
  newFolderSessionId,
  putFolderSession,
  sweepExpiredFolderSessions,
  type FolderSession,
} from "./session-store";
import { assertServerExecution } from "../../system/server-access";
import { assertArtifactTarget } from "../../deployments/uploaded-source";
import type { ProjectSourceEnv, ResolveOptions } from "../../deployments/prepare.service";

import { extractSourceArchive, sourceByteLimit } from "../../../../source-archive";
import { trackBackgroundWork } from "../../../lib/background-work";

/** How long a session (and the workspace/staging dir it points at) is valid —
 *  generous so upload → wizard → deploy comfortably fits. */
const SESSION_TTL_MS = 60 * 60_000;
/** Evict expired sessions (via the store) and clean up any staging dirs they
 *  owned. The store stays free of node:fs, so the fs cleanup lives here. */
function sweepExpired(now: number): void {
  for (const s of sweepExpiredFolderSessions(now)) {
    if (s.stagingDir) void trackBackgroundWork(rm(s.stagingDir, { recursive: true, force: true }).catch((diagnosticFailure) => {
      observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/folder/folder.service");
    }));
  }
}

export interface CreateFolderSessionInput extends FolderSessionInput {
  orgId: string;
  userId: string;
  /** Public base for this API as the CALLER reached it (controller resolves it
   *  from the request) — used to build `upload.absoluteUrl`. */
  apiBaseUrl?: string;
}

/**
 * Open a private staging directory and single-use upload ticket. Cloud placement
 * is authorized through the same server resource used by deployments.
 */
export async function createFolderSession(
  input: CreateFolderSessionInput,
  ctx?: ExecutionContext,
): Promise<FolderSessionResult> {
  if (input.artifact) assertArtifactTarget();
  const now = Date.now();
  sweepExpired(now);

  const id = newFolderSessionId();
  const expiresAt = now + SESSION_TTL_MS;

  let managedWorkspaceId: string | null = null;
  let serverId = input.serverId;
  if (env.CLOUD_MODE) {
    const project = input.projectId ? await repos.project.findByIdInOrganization(input.projectId, input.orgId) : null;
    if (input.projectId && !project) throw new AppError("Project not found", 404, "PROJECT_NOT_FOUND");
    if (project && input.serverId && project.serverId !== input.serverId) throw new AppError("Upload target differs from this project's server", 409, "CLOUD_WORKSPACE_TARGET_CONFLICT");
    // Explicit targets can be managed or connected. Only a new, unplaced
    // project should resolve the organization's default Cloud workspace.
    const targetId = project ? project.serverId : input.serverId;
    const selected = targetId
      ? await workspaceForServer(input.orgId, targetId)
      : project ? null : await resolveCloudProjectServer(input.orgId);
    serverId = selected?.server?.id;
    if (selected?.server) {
      if (ctx?.organizationId !== input.orgId)
        throw new AppError("An authenticated workspace context is required", 403, "CLOUD_WORKSPACE_ACCESS_REQUIRED");
      await authorization.authorize(ctx, { resourceType: "server", resourceId: selected.server.id, action: "write" });
      if (!selected.workspace) await assertServerExecution(selected.server);
      managedWorkspaceId = selected.workspace?.id ?? null;
    }
  }

  // Store only uploaded bytes on the control plane; builds run on the destination.
  const stagingRoot = process.env.OPENSHIP_NATIVE === "true" ? join(process.env.OPENSHIP_DATA_DIR!, "sources") : tmpdir();
  await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const stagingDir = await mkdtemp(join(stagingRoot, "openship-upload-"));
  const uploadTicket = randomBytes(24).toString("base64url");

  putFolderSession({
    id,
    orgId: input.orgId,
    userId: input.userId,
    projectId: input.projectId,
    serverId,
    managedWorkspaceId,
    mode: "api-relay",
    createdAt: now,
    expiresAt,
    stagingDir,
    uploadTicket,
    artifactUpload: input.artifact,
    uploaded: false,
    name: input.name,
  });

  return {
    sessionId: id,
    serverId,
    workspaceId: managedWorkspaceId ?? undefined,
    expiresAt,
    upload: {
      url: `projects/folder/upload/${id}`,
      // Resolved from the request when possible (so a desktop dynamic port / LAN
      // address isn't advertised as localhost), else the instance's public base —
      // which accounts for the dashboard same-origin proxy on a --public-url box.
      absoluteUrl: `${input.apiBaseUrl ?? resolveApiPublicUrl()}/api/projects/folder/upload/${id}`,
      method: "POST",
      headers: {
        "x-upload-ticket": uploadTicket,
        "Content-Type": input.artifact ? "application/zip" : "application/gzip",
      },
      requiresAuth: true,
      withCredentials: true,
    },
  };
}

/**
 * Stream a ticket-checked archive to private staging for both Cloud and self-hosted
 * sessions. Only the validated tree is available to scanning and deployment.
 */
export async function acceptRelayUpload(
  session: FolderSession,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  if (session.mode !== "api-relay" || !session.stagingDir) {
    throw new Error("Session does not accept relay uploads");
  }

  const temporary = await mkdtemp(join(dirname(session.stagingDir), "openship-transfer-"));
  const archivePath = join(temporary, "source.archive");
  const extracted = join(temporary, "source");
  try {
    await streamToFile(body, archivePath);
    await mkdir(extracted, { mode: 0o700 });
    let artifacts: FolderSession["artifacts"];
    if (session.artifactUpload) {
      const { preparePublish } = await import("../../../../artifacts/prepare");
      artifacts = await preparePublish(archivePath, join(temporary, "files"), extracted);
      await rename(archivePath, join(extracted, "publish.zip"));
    } else {
      await extractSourceArchive(archivePath, extracted);
    }
    // A failed upload never leaves a partially extracted source for scanning or
    // a retry, and archive members cannot overwrite the archive being read.
    await rm(session.stagingDir, { recursive: true, force: true });
    await rename(extracted, session.stagingDir);
    session.artifacts = artifacts;
    session.uploaded = true;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function streamToFile(body: ReadableStream<Uint8Array>, dest: string): Promise<void> {
  // `pipeline` handles backpressure, propagates errors from BOTH ends, and
  // destroys the streams on failure — so a disk-full/permission error rejects
  // here instead of surfacing as an unhandled 'error' that crashes the process.
  await pipeline(
    Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>),
    sourceByteLimit(),
    createWriteStream(dest, { flags: "wx", mode: 0o600 }),
  );
}

/**
 * Authoritative framework detection on the uploaded source.
 * Read the staging directory without running project commands.
 *
 * Any compose services found are remembered on the session. The first scan is
 * returned to the client and provides the baseline for detecting wizard edits;
 * the deploy step scans the same staged bytes again with its final project env
 * so Compose `.env` values and deploy-time values resolve in one scope.
 */
export type FolderScanOptions = ResolveOptions & {
  /** Keep the client-visible scan as the edit baseline. Deploy-time refreshes
   * must leave it untouched so a retry can still distinguish source state from
   * a real wizard override. */
  rememberServices?: boolean;
};

export async function scanFolderSession(session: FolderSession, opts: FolderScanOptions = {}) {
  const { rememberServices = true, ...resolveOptions } = opts;
  const info = await scanSource(session, resolveOptions);
  if (rememberServices) {
    session.services = info.services;
    session.rootEnv = info.rootEnv;
    session.openshipEnv = info.openshipEnv;
  }
  return info;
}

/**
 * Recover project env from the trusted uploaded bytes without running stack or
 * Compose detection. Used when the wizard deliberately selected single-app
 * mode, including its fast path where no client-visible source scan occurred.
 */
export async function resolveFolderSessionSourceEnv(
  session: FolderSession,
  rootDirectory = "",
): Promise<ProjectSourceEnv> {
  if (!session.stagingDir) throw new Error("Session has no staging directory");
  const { resolveSourceEnvFromLocal } = await import("../../deployments/local-source");
  return resolveSourceEnvFromLocal(session.stagingDir, rootDirectory);
}

async function scanSource(session: FolderSession, opts: ResolveOptions = {}) {
  if (!session.stagingDir) throw new Error("Session has no staging directory");
  const st = await stat(session.stagingDir).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/projects/folder/folder.service"); return null; });
  if (!st?.isDirectory()) throw new Error("Uploaded source not found");
  const { resolveFromLocal } = await import("../../deployments/local-source");
  // Staging paths are private implementation details, not project names.
  return resolveFromLocal(session.stagingDir, opts, session.name?.trim() || "app");
}
