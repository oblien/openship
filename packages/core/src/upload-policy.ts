import { MAX_SOURCE_BYTES } from "./operation-limits";

export const DASHBOARD_PROXY_PREFIX = "/api/proxy";

const folderRoute = "/folder/upload/";
const sessionBytes = 18;
// A session ID is unpadded base64url. Both the dashboard and Nginx match
// exactly the IDs issued by the session store.
const sessionPattern = `[A-Za-z0-9_-]{${Math.ceil(sessionBytes * 4 / 3)}}`;
const sourcePath = (sessionId: string) => `projects${folderRoute}${sessionId}`;

/** One ticketed relay for folder archives and published ZIPs. */
export const SOURCE_UPLOAD = {
  route: `${folderRoute}:sessionId`,
  path: sourcePath,
  apiPattern: `/api/${sourcePath(sessionPattern)}`,
  sessionBytes,
  maxBytes: MAX_SOURCE_BYTES,
  timeoutMs: 30 * 60_000,
} as const;

export const ACTIONS_RUNTIME_PATH = "/api/actions/runtime/";
export const MAX_ACTION_CHUNK_BYTES = 64 * 1024 * 1024;

const sourceUpload = new RegExp(`^${SOURCE_UPLOAD.apiPattern}$`);

/** Only these streaming receivers accept a forwarded Content-Length.
 * They independently bound the bytes read from the request. */
export function uploadContentLengthLimit(method: string, pathname: string): number {
  if (method === "POST" && sourceUpload.test(pathname)) return SOURCE_UPLOAD.maxBytes;
  if ((method === "PUT" || method === "PATCH") && pathname.startsWith(ACTIONS_RUNTIME_PATH))
    return MAX_ACTION_CHUNK_BYTES;
  return 0;
}
