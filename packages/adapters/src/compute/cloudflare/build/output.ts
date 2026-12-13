import { readCliWorker, WorkerOutputError } from "./cli-output";
import { WORKER_VARIABLE_NAME } from "@repo/core";
import type { WorkerBuildKind } from "./scripts";

type WorkerFile = { contentType: string; bytes: Uint8Array };
export interface CloudflareBuildOutput {
  assets: Array<WorkerFile & { path: string }>;
  modules: Array<WorkerFile & { name: string }>;
  mainModule?: string;
  compatibilityDate: string;
  compatibilityFlags: string[];
  native?: NativeSettings;
  cliRequirements?: ReturnType<typeof readCliWorker>["requirements"];
  next: boolean;
  vinext?: boolean;
  spa?: boolean;
  headers?: string;
  redirects?: string;
}

export const MAX_OUTPUT_BYTES = 128 * 1024 ** 2;
interface NativeSettings {
  compatibilityDate: string;
  compatibilityFlags: string[];
  vars: Record<string, unknown>;
  assets?: {
    binding?: string;
    run_worker_first?: boolean | string[];
    html_handling?: string;
    not_found_handling?: string;
  };
  observability?: Record<string, unknown>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Build output is untrusted, even after validation in the container. Reconstruct
// the allowed settings so it can never supply a binding type, target or credential.
function nativeSettings(value: unknown): NativeSettings {
  if (!record(value)) throw new Error("Missing native Worker configuration.");
  const { compatibilityDate, compatibilityFlags, vars, assets, observability } = value;
  if (
    typeof compatibilityDate !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate) ||
    !Array.isArray(compatibilityFlags) ||
    compatibilityFlags.some((flag) => typeof flag !== "string" || !/^[a-zA-Z0-9_]+$/.test(flag)) ||
    !record(vars) ||
    Object.keys(vars).some((name) => !WORKER_VARIABLE_NAME.test(name))
  )
    throw new WorkerOutputError("Invalid native Worker compatibility settings or variables.");
  const result: NativeSettings = { compatibilityDate, compatibilityFlags, vars };
  if (assets !== undefined) {
    if (!record(assets)) throw new Error("Invalid native Worker assets.");
    const { binding, run_worker_first, html_handling, not_found_handling } = assets;
    if (
      (binding !== undefined &&
        (typeof binding !== "string" || !WORKER_VARIABLE_NAME.test(binding))) ||
      (run_worker_first !== undefined &&
        typeof run_worker_first !== "boolean" &&
        (!Array.isArray(run_worker_first) ||
          run_worker_first.some((p) => typeof p !== "string"))) ||
      (html_handling !== undefined && typeof html_handling !== "string") ||
      (not_found_handling !== undefined && typeof not_found_handling !== "string")
    )
      throw new WorkerOutputError("Invalid native Worker asset routing.");
    if (binding && Object.hasOwn(vars, binding))
      throw new Error("Duplicate Worker assets binding.");
    result.assets = { binding, run_worker_first, html_handling, not_found_handling };
  }
  if (observability !== undefined) {
    if (!record(observability)) throw new Error("Invalid Worker observability configuration.");
    result.observability = observability;
  }
  return result;
}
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
export function decodeOutput(
  raw: Buffer,
  kind: WorkerBuildKind,
  mode?: string,
): CloudflareBuildOutput {
  const end = raw.indexOf(10);
  if (end < 0 || end > 4 * 1024 ** 2 || raw.length > MAX_OUTPUT_BYTES)
    throw new Error("Invalid Cloudflare build output.");
  const { files, mainModule, compatibilityDate, spa, native, cli, multipleWorkers } = JSON.parse(
    raw.toString("utf8", 0, end),
  );
  if (kind === "cf" && multipleWorkers)
    throw new WorkerOutputError("Select a single default Worker project.");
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
  const config = kind === "cf" ? readCliWorker(cli, mode) : undefined;
  if (config) {
    if (config.main !== mainModule) throw new Error("Cloudflare entry module changed.");
    result.cliRequirements = config.requirements;
  }
  if (kind === "native" || config) {
    result.native = nativeSettings(config ? config.settings : native);
    result.compatibilityDate = result.native.compatibilityDate;
    result.compatibilityFlags = result.native.compatibilityFlags;
  }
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
      if (config) {
        // Cloudflare Vite emits partial manifests. Only JavaScript and
        // source maps have implicit types. Other files need explicit entries.
        const entry = Object.hasOwn(config.modules, path)
          ? config.modules[path]
          : config.partial && /\.m?js$/.test(path)
            ? { type: "esm" }
            : config.partial && path.endsWith(".map")
              ? { type: "sourcemap" }
              : undefined;
        const type = entry && typeof entry === "object" && "type" in entry ? entry.type : undefined;
        if (type === "sourcemap" && path.endsWith(".map")) continue;
        const mime =
          type === "esm"
            ? "application/javascript+module"
            : type === "cjs" || type === "commonjs"
              ? "application/javascript"
              : type === "wasm" || type === "compiled-wasm"
                ? "application/wasm"
                : type === "text"
                  ? "text/plain"
                  : type === "data"
                    ? "application/octet-stream"
                    : undefined;
        if (!mime) throw new WorkerOutputError("Unsupported or undeclared Cloudflare module.");
        result.modules.push({ name: path, contentType: mime, bytes });
      } else result.modules.push({ name: path, contentType, bytes });
    } else if (path === "_headers" || path === "_redirects") {
      if (size > 256 * 1024) throw new Error("Cloudflare routing file is too large.");
      if (path === "_headers") result.headers = bytes.toString("utf8");
      else result.redirects = bytes.toString("utf8");
    } else {
      result.assets.push({ path: "/" + path, contentType, bytes });
    }
  }
  // The builder deliberately omits source maps. They never enter the
  // Worker module set or public assets, even with observability enabled.
  if (
    config &&
    Object.entries(config.modules).some(([name, entry]) => {
      if (name.endsWith(".map") && record(entry) && entry.type === "sourcemap") return false;
      return !seen.has("true:" + name);
    })
  )
    throw new WorkerOutputError("Cloudflare bundle is missing a declared module.");
  if (offset !== raw.length) throw new Error("Unexpected data in Cloudflare build output.");
  if (result.native && !!result.native.assets !== !!result.assets.length)
    throw new Error("The Worker assets configuration does not match the uploaded files.");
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
      throw new WorkerOutputError("Cloudflare Worker entry module is missing.");
    result.mainModule = mainModule;
  }
  return result;
}
