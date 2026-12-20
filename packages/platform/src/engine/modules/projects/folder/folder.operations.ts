import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { cp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { AppError, NotFoundError } from "@repo/core";
import type { SourceDependencies } from "../../../../sources";
import { prepareArtifactFile, prepareSourceDirectory, validateSourceDirectory, SOURCE_EXCLUSIONS } from "../../../../source-files";
import { assertNativeSourcePath } from "../../../native/source-policy";
import { getFolderSession, deleteFolderSession } from "./session-store";
import { audit } from "../../../lib/audit-emitter";
import { pickRevealed } from "../../../lib/env-reveal";

function sessionFor(id: string, organizationId: string) {
  const session = getFolderSession(id);
  if (!session || session.orgId !== organizationId) throw new NotFoundError("Upload session", id);
  return session;
}

export const sourceDependencies: SourceDependencies = {
  projectForSession: (ctx, id) => sessionFor(id, ctx.organizationId).projectId,
  open: async (ctx, input, apiBaseUrl) => (await import("./folder.service")).createFolderSession({ ...input, orgId: ctx.organizationId, userId: ctx.userId, apiBaseUrl }, ctx),
  async stage(ctx, input) {
    const { createFolderSession, acceptRelayUpload } = await import("./folder.service");
    const root = process.env.OPENSHIP_DATA_DIR ? join(process.env.OPENSHIP_DATA_DIR, "sources") : undefined;
    const source = input.source.type === "artifact"
      ? await prepareArtifactFile(await assertNativeSourcePath(input.source.path))
      : await prepareSourceDirectory(input.source, { temporaryRoot: root, validatePath: assertNativeSourcePath });
    let id: string | undefined;
    try {
      const result = await createFolderSession({
        orgId: ctx.organizationId, userId: ctx.userId, projectId: input.projectId, serverId: input.serverId,
        name: input.name ?? ("path" in source ? source.name : source.temporary ? "app" : basename(source.directory)),
        stack: input.stack, packageManager: input.packageManager, artifact: "path" in source ? true : undefined,
      }, ctx);
      id = result.sessionId;
      const session = sessionFor(id, ctx.organizationId);
      if ("path" in source) {
        await acceptRelayUpload(session, Readable.toWeb(createReadStream(source.path)) as ReadableStream<Uint8Array>);
      } else {
        await cp(source.directory, session.stagingDir!, {
          recursive: true, dereference: true,
          filter: path => !SOURCE_EXCLUSIONS.has(basename(path)),
        });
        await validateSourceDirectory(session.stagingDir!);
        session.uploaded = true;
      }
      return { sessionId: id, serverId: result.serverId, workspaceId: result.workspaceId, expiresAt: result.expiresAt };
    } catch (error) {
      if (id) {
        const session = deleteFolderSession(id);
        if (session?.stagingDir) await rm(session.stagingDir, { recursive: true, force: true });
      }
      throw error;
    } finally { if ("dispose" in source) await source.dispose(); }
  },
  async scan(ctx, id, options) {
    const [{ projectInfoToScanResponse }, { scanFolderSession }] = await Promise.all([import("../../deployments/prepare.service"), import("./folder.service")]);
    const session = sessionFor(id, ctx.organizationId);
    if (session.artifactUpload) {
      if (!session.uploaded || !session.artifacts?.length) throw new AppError("Finish uploading the ZIP first", 409);
      // Selection is immutable once made. A later scan or a second tab cannot
      // change the entry point between project review and deployment.
      if (options.entry) {
        const match = session.artifacts.find(row => row.artifact.entry === options.entry);
        if (!match) throw new AppError("Unknown artifact entry", 400);
        session.artifacts = [match];
      }
      const { artifact, port } = session.artifacts[0]!;
      const { kind, runtime, digest, entry, architecture } = artifact;
      const name = session.name?.trim() || "app";
      const scan = projectInfoToScanResponse({
        repository: { name, full_name: name, owner: { login: "upload" }, private: true, default_branch: "main" },
        stack: "docker", projectType: "docker", category: "docker", packageManager: kind,
        installCommand: "", buildCommand: "", startCommand: "", buildImage: "",
        productionPaths: [], outputDirectory: ".", rootDirectory: ".", port, runtimeMode: "docker",
        productionMode: "standalone", workloadType: "web",
      }, options);
      return { ...scan, serverId: session.serverId, ...(session.artifacts.length === 1
        ? { artifact: { entry, kind, runtime, digest, architecture } }
        : { artifactEntries: session.artifacts.map(row => row.artifact.entry) }) };
    }
    if (options.entry) throw new AppError("Entry selection requires an artifact ZIP", 400);
    return { ...projectInfoToScanResponse(await scanFolderSession(session), options), serverId: session.serverId, workspaceId: session.managedWorkspaceId ?? undefined };
  },
  async upload(ctx, id, ticket, body) {
    const session = sessionFor(id, ctx.organizationId);
    if (session.mode !== "api-relay") throw new AppError("Session does not accept relay uploads", 400);
    if (!ticket || ticket !== session.uploadTicket) throw new AppError("Invalid upload ticket", 403);
    if (!body) throw new AppError("Empty upload", 400);
    if (session.uploaded || session.uploading) throw new AppError("This upload session has already received source", 409, "SOURCE_ALREADY_UPLOADED");
    session.uploading = true;
    try { await (await import("./folder.service")).acceptRelayUpload(session, body); }
    finally { session.uploading = false; }
  },
  async reveal(ctx, id, input) {
    const session = sessionFor(id, ctx.organizationId);
    const service = session.services?.find(row => row.name === input.service);
    if (!service) throw new NotFoundError("Service in upload session", input.service);
    return pickRevealed(service.environment, input.keys);
  },
  recordAudit(ctx, operation, sessionId, after) {
    audit.recordAsync({ organizationId: ctx.organizationId, actorUserId: ctx.userId, source: ctx.source ?? "api", ipAddress: ctx.clientIp, userAgent: ctx.userAgent, sourceClientId: ctx.sourceClientId }, {
      eventType: "project:write", resourceType: "project", resourceId: "*", after: { operation, sessionId, ...(after as Record<string, unknown> | undefined) },
    });
  },
};
