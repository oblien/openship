import type { StaticUploadProject, StaticUploadStatus } from "@repo/core";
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
  staticUpload: () => api.get<StaticUploadStatus>(endpoints.projects.folderStatic, { dedupe: false }),
  deployStatic: (sessionId: string, project?: StaticUploadProject | null) => {
    const expected = project?.activeDeploymentId ?? project?.projectId ?? "new";
    return api.post<StaticUploadProject>(`${endpoints.projects.folderStatic}/${sessionId}/${expected}`, undefined, { timeout: 120_000 });
  },

  /** Open an upload session; server returns an opaque upload target. */
  createSession: (body: { serverId?: string; name?: string }) =>
    api.post<FolderSessionResult>(endpoints.projects.folderSession, body),

  /** Detect the project settings from the staged source. */
  scan: (sessionId: string, options: { includeEnv?: boolean } = {}) =>
    api.post<FolderScanResponse>(endpoints.projects.folderScan(sessionId), options),

  /** Upload the gzipped tarball to the session's target. Destination-agnostic. */
  async upload(session: FolderSessionResult, gz: Blob): Promise<void> {
    const { url, method, headers, withCredentials } = session.upload;
    // The API relay must use the same active organization as the session.
    // Keep external upload targets separate from OpenShip's request headers.
    if (withCredentials && url === endpoints.projects.folderUpload(session.sessionId)) {
      await api.post(url, gz, { headers, timeout: 15 * 60_000 });
      return;
    }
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
