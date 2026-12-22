/** Limits for already-built public files. No builds run on the shared publisher. */
export const STATIC_SITE_MAX_BYTES = 25_000_000;
export const STATIC_SITE_MAX_FILES = 1_000;

export interface StaticUploadProject {
  projectId: string;
  serverId: string;
  hostname: string;
  activeDeploymentId: string | null;
}

export interface StaticUploadStatus {
  available: boolean;
  project: StaticUploadProject | null;
}

export type StaticSiteIssue = "missingIndex" | "tooLarge" | "tooMany" | "unsupported";

/** Explicit opt-in for public browser assets. Adding a build output type to a
 * provider must never implicitly allow it in a raw, user-selected directory. */
export const PUBLIC_ASSET_TYPES = {
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  webmanifest: "application/manifest+json",
  wasm: "application/wasm",
  ico: "image/x-icon",
  avif: "image/avif",
  webp: "image/webp",
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  vtt: "text/vtt",
  woff: "font/woff",
  woff2: "font/woff2",
  otf: "font/otf",
  ttf: "font/ttf",
  eot: "application/vnd.ms-fontobject",
} as const;

// These exact root files are useful without allowing arbitrary JSON, XML or text.
const rootMetadata = new Set(["robots.txt", "sitemap.xml", "manifest.json"]);
const privateScriptNames = new Set(["server", "credential", "credentials", "secret", "secrets"]);

export function isPublicAssetPath(path: string): boolean {
  return path.length <= 512 && path.split("/").every(segment =>
    !!segment && !segment.startsWith(".") && segment.toLowerCase() !== "node_modules" &&
    !/[\\\x00-\x1f\x7f:*?"<>|#%]/.test(segment),
  );
}

function isPublicAsset(path: string): boolean {
  if (!isPublicAssetPath(path)) return false;
  if (rootMetadata.has(path)) return true;
  const filename = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return false;
  const extension = filename.slice(dot + 1);
  if (!Object.hasOwn(PUBLIC_ASSET_TYPES, extension)) return false;
  // Catch accidental source uploads. A filename cannot establish that the
  // contents are public, so the owner still confirms publication.
  if (extension === "js" || extension === "mjs") {
    const stem = filename.slice(0, dot);
    return !privateScriptNames.has(stem) && !stem.endsWith(".config");
  }
  return true;
}

export function staticSiteIssue(files: Iterable<{ path: string; size: number }>): StaticSiteIssue | null {
  let count = 0;
  let bytes = 0;
  let index = false;
  for (const { path, size } of files) {
    if (++count > STATIC_SITE_MAX_FILES) return "tooMany";
    if (!Number.isSafeInteger(size) || size < 0 || !isPublicAsset(path)) return "unsupported";
    bytes += size;
    if (bytes > STATIC_SITE_MAX_BYTES) return "tooLarge";
    if (path === "index.html" && size > 0) index = true;
  }
  return index ? null : "missingIndex";
}
