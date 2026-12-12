import type { WorkerBuildKind } from "./scripts";

type WorkerFile = { contentType: string; bytes: Uint8Array };
export interface CloudflareBuildOutput {
  assets: Array<WorkerFile & { path: string }>;
  modules: Array<WorkerFile & { name: string }>;
  mainModule?: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  next: boolean;
  vinext?: boolean;
  spa?: boolean;
  headers?: string;
  redirects?: string;
}

export const MAX_OUTPUT_BYTES = 128 * 1024 ** 2;
const assetTypes: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  txt: "text/plain",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  xml: "application/xml",
  pdf: "application/pdf",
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
  woff: "font/woff",
  woff2: "font/woff2",
  otf: "font/otf",
  ttf: "font/ttf",
  wasm: "application/wasm",
  csv: "text/csv",
  zip: "application/zip",
};
const moduleTypes: Record<string, string> = {
  js: "application/javascript+module",
  mjs: "application/javascript+module",
  cjs: "application/javascript",
  wasm: "application/wasm",
  txt: "text/plain",
  html: "text/plain",
};

// Read an untrusted, length-delimited manifest followed by the raw bytes. No
// repository or archive paths are ever extracted onto the controller.
export function decodeOutput(raw: Buffer, kind: WorkerBuildKind): CloudflareBuildOutput {
  const end = raw.indexOf(10);
  if (end < 0 || end > 4 * 1024 ** 2 || raw.length > MAX_OUTPUT_BYTES)
    throw new Error("Invalid Cloudflare build output.");
  const { files, mainModule, compatibilityDate, spa } = JSON.parse(raw.toString("utf8", 0, end));
  if (!Array.isArray(files) || files.length > 22000)
    throw new Error("Invalid Cloudflare build manifest.");
  const vinext = kind === "vinext";
  if (
    vinext &&
    (typeof compatibilityDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate))
  )
    throw new Error("Missing Workers compatibility date in vinext output.");
  const result: CloudflareBuildOutput = {
    assets: [],
    modules: [],
    next: vinext || kind === "opennext",
    vinext,
    compatibilityDate: vinext ? compatibilityDate : "2026-07-01",
    compatibilityFlags:
      kind === "static"
        ? []
        : kind === "opennext"
          ? ["nodejs_compat", "global_fetch_strictly_public"]
          : ["nodejs_compat"],
    spa: kind === "static" && spa === true,
  };
  const seen = new Set<string>();
  let offset = end + 1;
  for (const { path, module, size } of files) {
    if (
      typeof path !== "string" ||
      !path ||
      path.length > 1024 ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      /[\\\x00-\x1f?#]/.test(path) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 25 * 1024 ** 2 ||
      offset + size > raw.length ||
      typeof module !== "boolean" ||
      seen.has(module + ":" + path)
    )
      throw new Error("Invalid file in Cloudflare build output.");
    seen.add(module + ":" + path);
    const bytes = raw.subarray(offset, offset + size);
    offset += size;
    const ext = path.split(".").pop()!.toLowerCase();
    const types = module ? moduleTypes : assetTypes;
    const contentType = Object.hasOwn(types, ext) ? types[ext]! : "application/octet-stream";
    if (module) {
      if (kind === "static") throw new Error("A static build cannot publish a Worker module.");
      result.modules.push({ name: path, contentType, bytes });
    } else if (path === "_headers" || path === "_redirects") {
      if (size > 256 * 1024) throw new Error("Cloudflare routing file is too large.");
      if (path === "_headers") result.headers = bytes.toString("utf8");
      else result.redirects = bytes.toString("utf8");
    } else {
      result.assets.push({ path: "/" + path, contentType, bytes });
    }
  }
  if (offset !== raw.length) throw new Error("Unexpected data in Cloudflare build output.");
  if (kind === "static") {
    if (!result.assets.some((file) => file.path === "/index.html"))
      throw new Error(
        "Cloudflare static output must include index.html. Check the output directory.",
      );
  } else {
    if (
      !result.modules.some(
        (file) => file.name === mainModule && file.contentType === "application/javascript+module",
      )
    )
      throw new Error("Cloudflare Worker entry module is missing.");
    result.mainModule = mainModule;
  }
  return result;
}
