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

export type StaticSiteIssue =
  | { kind: "missingIndex" | "tooLarge" | "tooMany" }
  | { kind: "unsupported"; path: string };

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
  return path.length <= 512 && !path.startsWith("~") && path.split("/").every(segment =>
    !!segment && !segment.startsWith(".") && segment.toLowerCase() !== "node_modules" &&
    !/[\\\x00-\x1f\x7f:*?"<>|#%]/.test(segment),
  );
}

function isBrowserAsset(path: string): boolean {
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

// Next exports route data alongside HTML. Match the export layout rather than
// treating every text or JSON file in the selected folder as publishable.
function isNextRouteData(path: string, paths: ReadonlySet<string>): boolean {
  const data = /^_next\/data\/([^/]+)\/(.+)\.json$/.exec(path);
  if (data) {
    const [, buildId, route] = data;
    return paths.has(`_next/static/${buildId}/_buildManifest.js`) &&
      (paths.has(`${route}.html`) || paths.has(`${route}/index.html`));
  }
  if (!path.endsWith(".txt")) return false;
  // App Router navigation payloads have an HTML sibling. Next 16 also
  // emits __next.* segments inside each route (with or without trailingSlash).
  if (paths.has(path.slice(0, -4) + ".html")) return true;
  const slash = path.lastIndexOf("/");
  if (!path.slice(slash + 1).startsWith("__next.")) return false;
  const index = path.slice(0, slash + 1) + "index";
  const route = path.slice(0, slash);
  return (paths.has(index + ".html") && paths.has(index + ".txt")) ||
    (slash > 0 && paths.has(route + ".html") && paths.has(route + ".txt"));
}

export function staticSiteIssue(files: Iterable<{ path: string; size: number }>): StaticSiteIssue | null {
  const paths = new Set<string>();
  let bytes = 0;
  let index = false;
  let nextExport = false;
  for (const { path, size } of files) {
    if (paths.size >= STATIC_SITE_MAX_FILES) return { kind: "tooMany" };
    if (!Number.isSafeInteger(size) || size < 0 || !isPublicAssetPath(path) || paths.has(path))
      return { kind: "unsupported", path };
    paths.add(path);
    bytes += size;
    if (bytes > STATIC_SITE_MAX_BYTES) return { kind: "tooLarge" };
    if (path === "index.html" && size > 0) index = true;
    if (/^_next\/static\/[^/]+\/_buildManifest\.js$/.test(path)) nextExport = true;
  }
  if (!index) return { kind: "missingIndex" };
  // Directory order differs across browsers and the staging filesystem.
  for (const path of paths) {
    if (!isBrowserAsset(path) && !(nextExport && isNextRouteData(path, paths)))
      return { kind: "unsupported", path };
  }
  return null;
}
