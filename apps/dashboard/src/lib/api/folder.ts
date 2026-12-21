import type { FolderSessionResult } from "@repo/contracts";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { api, getApiBaseUrl } from "./client";
import { endpoints } from "./endpoints";
import type { PrepareProjectResponse } from "./deploy";

export type FolderScanResponse = Omit<PrepareProjectResponse, "repository"> & {
  name: string;
  sessionId: string;
  workspaceId?: string;
  serverId?: string;
};

export const folderApi = {
  /** Open an upload session; server returns an opaque upload target. */
  createSession: (body: { serverId?: string; name?: string }) =>
    api.post<FolderSessionResult>(endpoints.projects.folderSession, body),

  /** Detect the project settings from the staged source. */
  scan: (sessionId: string, options: { includeEnv?: boolean } = {}) =>
    api.post<FolderScanResponse>(endpoints.projects.folderScan(sessionId), options),

  /** Upload the gzipped tarball to the session's target. Destination-agnostic. */
  async upload(session: FolderSessionResult, gz: Blob): Promise<void> {
    const { url, method, headers, withCredentials } = session.upload;
    // Absolute URL → use as-is; relative path → resolve against the API base.
    const target = /^https?:\/\//i.test(url)
      ? url
      : `${getApiBaseUrl().replace(/\/$/, "")}/${url.replace(/^\//, "")}`;

    const res = await fetch(target, {
      method,
      headers,
      body: gz,
      credentials: withCredentials ? "include" : "omit",
    });
    if (!res.ok) {
      const detail = await res.text().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "dashboard/lib/api/folder"); return ""; });
      throw new Error(`Upload failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
  },
};
