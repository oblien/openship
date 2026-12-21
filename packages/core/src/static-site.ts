/** A ready-to-serve directory. These are publication limits, never build allowances. */
export const STATIC_SITE_MAX_BYTES = 25_000_000;
export const STATIC_SITE_MAX_FILES = 1_000;

export interface StaticSite {
  hostname: string;
  revision: string;
  bytes: number;
  files: number;
  published: boolean;
}

export interface StaticSiteStatus {
  available: boolean;
  site: StaticSite | null;
}

export type StaticSiteIssue = "missingIndex" | "tooLarge" | "tooMany" | "unsupported";

// Accept public browser assets. File names can flag common sources and
// configuration, but only the owner knows whether an asset is public.
const privateFile = /(?:^|\/)(?:(?:server|credentials?|secrets?|\.env)\.[cm]?js|[^/]+\.config\.[cm]?js)$/i;
const assets = /\.(?:html?|css|js|mjs|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|wav|webmanifest|wasm|vtt)$/i;
const metadata = new Set(["robots.txt", "sitemap.xml", "manifest.json", "site.webmanifest", "favicon.ico"]);

export function staticSiteIssue(files: Iterable<{ path: string; size: number }>): StaticSiteIssue | null {
  let count = 0;
  let bytes = 0;
  let index = false;
  for (const { path, size } of files) {
    if (++count > STATIC_SITE_MAX_FILES) return "tooMany";
    bytes += size;
    if (bytes > STATIC_SITE_MAX_BYTES) return "tooLarge";
    if (
      path.length > 512 || privateFile.test(path) ||
      path.split("/").some(segment =>
        !segment || segment.startsWith(".") || segment === "node_modules" ||
        /[\\\x00-\x1f\x7f:*?"<>|#%]/.test(segment),
      ) ||
      (!assets.test(path) && !metadata.has(path))
    ) return "unsupported";
    if (path === "index.html" && size > 0) index = true;
  }
  return index ? null : "missingIndex";
}
