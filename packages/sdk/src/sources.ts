/** Remote source transport. Shared operations own scanning, project creation and deployment. */
import { createReadStream, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { prepareArtifactFile, prepareSourceDirectory, archiveSourceDirectory, assertSourceStagingOutside } from "@repo/platform/source-files";
import type { FolderSessionInput, StageSourceInput, StagedSource } from "@repo/contracts";
import type { HttpClient } from "./http";
import { requestSourceSession } from "./source-client";

function detectPackageManager(dir: string): string | undefined {
  if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))) return "bun";
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  if (existsSync(join(dir, "package.json"))) return "npm";
  return undefined;
}
function detectStack(dir: string): string | undefined {
  if (existsSync(join(dir, "go.mod"))) return "go";
  if (existsSync(join(dir, "Cargo.toml"))) return "rust";
  if (existsSync(join(dir, "requirements.txt")) || existsSync(join(dir, "pyproject.toml"))) return "python";
  if (existsSync(join(dir, "package.json"))) return "node";
  return undefined;
}

export async function stageRemoteSource(http: HttpClient, input: StageSourceInput, options: { signal?: AbortSignal; onStep?: (message: string) => void } = {}): Promise<StagedSource> {
  const { signal, onStep } = options;
  signal?.throwIfAborted();
  async function upload(path: string, hints: FolderSessionInput, size?: number) {
    onStep?.("Creating upload session");
    const result = await requestSourceSession(http, {
      projectId: input.projectId, serverId: input.serverId, ...hints,
    }, signal);
    const stream = createReadStream(path);
    try {
      onStep?.("Uploading source");
      // A known length lets the API relay stream large archives through its byte limiter.
      const target = size
        ? { ...result.upload, headers: { ...result.upload.headers, "Content-Length": String(size) } }
        : result.upload;
      await http.upload(target, Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        signal, duplex: "half", ...(hints.artifact && { timeoutMs: 30 * 60_000 }),
      });
    } finally { stream.destroy(); }
    return { sessionId: result.sessionId, serverId: result.serverId, workspaceId: result.workspaceId, expiresAt: result.expiresAt };
  }
  if (input.source.type === "artifact") {
    const file = await prepareArtifactFile(input.source.path);
    return upload(file.path, { name: input.name ?? file.name, artifact: true }, file.size);
  }
  const source = await prepareSourceDirectory(input.source, {
    signal,
    validatePath: async path => (await assertSourceStagingOutside(path)).directory,
  });
  try {
    onStep?.("Packaging folder");
    const archive = await archiveSourceDirectory(source.directory, { signal });
    try {
      return await upload(archive.path, {
        name: input.name ?? (source.temporary ? "app" : basename(source.directory)),
        packageManager: input.packageManager ?? detectPackageManager(source.directory),
        stack: input.stack ?? detectStack(source.directory),
      });
    } finally { await archive.dispose(); }
  } finally { await source.dispose(); }
}
