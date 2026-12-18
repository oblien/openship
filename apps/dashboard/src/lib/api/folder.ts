import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { api, getApiBaseUrl } from "./client";
import { endpoints } from "./endpoints";
import type { ScanProjectResponse } from "./projects";

/**
 * Folder-upload deploy API (SaaS + self-hosted).
 *
 * The client is deliberately DUMB about where the bytes go: the server hands
 * back an opaque `upload` descriptor (url + headers + method), and we just POST
 * the tar.gz there. It doesn't know whether that's an Oblien workspace, this
 * API, or a future object store — the destination is server-owned and can
 * change without touching this file.
 */

/** Opaque upload target — mirror of the server's UploadTarget. */
export interface UploadTarget {
  /** Absolute URL, or an API-relative path resolved against the API base. */
  url: string;
  /** Pre-resolved absolute form, for clients with no API base of their own
   *  (MCP/curl). The browser deliberately keeps using `url` + its own base:
   *  same-origin is what makes the session cookie work. */
  absoluteUrl: string;
  method: "POST";
  headers: Record<string, string>;
  /** Target needs the caller's API credentials (the same-origin relay) — the
   *  browser supplies them via `withCredentials`. */
  requiresAuth: boolean;
  withCredentials: boolean;
}

export interface FolderSession {
  workspaceId?: string;
  success: boolean;
  sessionId: string;
  expiresAt: number;
  upload: UploadTarget;
}

export type FolderScanResponse = ScanProjectResponse & { publishedApp?: { entry: string; runtime: string; digest: string }; sessionId: string; workspaceId?: string; serverId?: string };

export const folderApi = {
  /** Open an upload session; server returns an opaque upload target. */
  createSession: (body: { dotnetZip?: { entry?: string }; serverId?: string; stack?: string; packageManager?: string; name?: string }) =>
    api.post<FolderSession>(endpoints.projects.folderSession, body),

  /** Authoritative framework detection on the uploaded source (fallback path;
   *  the UI normally seeds from the user-picked stack instead). */
  scan: (sessionId: string, options: { includeEnv?: boolean } = {}) =>
    api.post<FolderScanResponse>(endpoints.projects.folderScan(sessionId), options),

  /** Upload the gzipped tarball to the session's target. Destination-agnostic. */
  async upload(session: FolderSession, gz: Blob): Promise<void> {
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
      if (headers["Content-Type"] === "application/zip") {
        let message = detail;
        try { message = JSON.parse(detail).error || detail; }
        catch (error) { observeCaughtError(error, "dashboard/lib/api/folder"); }
        throw new Error(String(message).slice(0, 4096));
      }
      throw new Error(`Upload failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
    }
  },
};
