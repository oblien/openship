import { SOURCE_UPLOAD, type StaticUploadArchive, type StaticUploadProject, type StaticUploadStatus, type StaticUploadTicket } from "@repo/core";
import type { FolderSessionResult, FolderSessionInput, FolderScanInput, SourceScan } from "@repo/contracts";
import type { FolderFile } from "@/utils/tarGz";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { api, getApiBaseUrl } from "./client";
import { endpoints } from "./endpoints";
import type { PrepareProjectResponse } from "./deploy";

export type FolderScanResponse = Omit<PrepareProjectResponse, "repository"> & Pick<SourceScan, "artifact" | "artifactEntries"> & {
  name: string;
  sessionId: string;
  workspaceId?: string;
  serverId?: string;
};

export const folderApi = {
  staticUpload: () => api.get<StaticUploadStatus>(endpoints.projects.folderStatic, { dedupe: false }),
  async prepareStatic(files: FolderFile[]) {
    const { zipFolder, uploadDigest } = await import("oblien/uploads");
    const zip = await zipFolder(files.map(({ path, file }) => ({ path, data: file })));
    return { zip, archive: { size: zip.size, sha256: await uploadDigest(zip) } };
  },
  openStatic: (input: {
    name: string; serverId?: string; files: { path: string; size: number }[]; archive: StaticUploadArchive;
  }, project?: StaticUploadProject | null) =>
    api.post<StaticUploadTicket>(`${endpoints.projects.folderStatic}/session`, {
      ...input, expected: project?.activeDeploymentId ?? project?.projectId ?? "new",
    }),
  async uploadStatic({ permit }: StaticUploadTicket, zip: Blob) {
    const { uploadFile } = await import("oblien/uploads");
    await uploadFile(permit, zip, { timeoutMs: 120_000 });
  },
  deployStatic: (sessionId: string) =>
    api.post<StaticUploadProject>(`${endpoints.projects.folderStatic}/publish`, { sessionId }, { timeout: 120_000 }),

  /** Open an upload session; server returns an opaque upload target. */
  createSession: (body: FolderSessionInput) =>
    api.post<FolderSessionResult>(endpoints.projects.folderSession, body),

  /** Detect the project settings from the staged source. */
  scan: (sessionId: string, options: FolderScanInput = {}) =>
    api.post<FolderScanResponse>(endpoints.projects.folderScan(sessionId), options),

  /** Upload the archive to the session's target. Destination-agnostic. */
  async upload(session: FolderSessionResult, archive: Blob): Promise<void> {
    const { url, method, headers, withCredentials } = session.upload;
    // The API relay must use the same active organization as the session.
    // Keep external upload targets separate from OpenShip's request headers.
    if (withCredentials && url === endpoints.projects.folderUpload(session.sessionId)) {
      await api.post(url, archive, { headers, timeout: SOURCE_UPLOAD.timeoutMs });
      return;
    }
    // Absolute URL → use as-is; relative path → resolve against the API base.
    const target = /^https?:\/\//i.test(url)
      ? url
      : `${getApiBaseUrl().replace(/\/$/, "")}/${url.replace(/^\//, "")}`;

    const res = await fetch(target, {
      method,
      headers,
      body: archive,
      redirect: "error",
      credentials: withCredentials ? "include" : "omit",
    });
    if (!res.ok) {
      const detail = await res.text().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/lib/api/folder"); return ""; });
      throw new Error(`Upload failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
  },
};
