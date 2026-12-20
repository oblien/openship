import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { api, getApiBaseUrl } from "./client";
import { endpoints } from "./endpoints";
import type { FolderScanInput, FolderSessionInput, FolderSessionResult, SourceScan } from "@repo/contracts";
import type { ScanProjectResponse } from "./projects";

/**
 * Folder-upload deploy API (SaaS + self-hosted).
 *
 * The client is deliberately DUMB about where the bytes go: the server hands
 * back an opaque `upload` descriptor (url + headers + method), and we just POST
 * the archive there. It doesn't know whether that's an Oblien workspace, this
 * API, or a future object store — the destination is server-owned and can
 * change without touching this file.
 */

export type UploadTarget = FolderSessionResult["upload"];
export type FolderSession = FolderSessionResult & { success: boolean };
export type FolderScanResponse = Omit<ScanProjectResponse, "path"> &
  Pick<SourceScan, "artifact" | "artifactEntries" | "workspaceId" | "serverId"> & { sessionId: string };

export const folderApi = {
  /** Open an upload session; server returns an opaque upload target. */
  createSession: (body: FolderSessionInput) =>
    api.post<FolderSession>(endpoints.projects.folderSession, body),

  /** Use server detection unless the user explicitly selects a framework. */
  scan: (sessionId: string, options: FolderScanInput = {}) =>
    api.post<FolderScanResponse>(endpoints.projects.folderScan(sessionId), options),

  /** Upload the archive to the session's target. Destination-agnostic. */
  async upload(session: FolderSession, archive: Blob): Promise<void> {
    const { url, method, headers, withCredentials } = session.upload;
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
      let message = detail;
      if (res.headers.get("content-type")?.includes("application/json")) {
        try {
          const response = JSON.parse(detail);
          if (typeof response.error === "string") message = response.error;
        } catch (error) { observeCaughtError(error, "dashboard/lib/api/folder"); }
      }
      throw new Error(message?.slice(0, 500) || `Upload failed (${res.status})`);
    }
  },
};
