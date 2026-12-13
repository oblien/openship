import {
  WORKER_ASSET_KEYS,
  WORKER_BUILD_KEYS,
  WORKER_CONFIG_FILES,
  WORKER_ENV_BINDINGS,
  WORKER_STORAGE,
  WORKER_EVENT_KEYS,
} from "@repo/core";

// Runs only in the disposable builder. No provider credentials or production
// variables are available here. Wrangler is used strictly for local packaging.
export const nativeBundle = String.raw`
const dist = path.join(home, "compiled");
const outfile = path.join(dist, "worker.js");
const candidates = ${JSON.stringify(WORKER_CONFIG_FILES)}.filter(file => fs.existsSync(file));
if (candidates.length > 1) throw new Error("Keep one Wrangler configuration in the selected project directory.");
if (fs.existsSync("cloudflare.config.ts"))
  throw new Error("Cloudflare CLI configuration is not supported by the Wrangler builder.");
const config = candidates[0];
if (!config) {
  if (cfg.events) throw new Error("Approved events require a Wrangler configuration.");
  if (cfg.storage?.length) throw new Error("The approved storage bindings require a Wrangler configuration.");
  // Explicit Cloudflare Worker selection also supports a bare ES module.
  if (cfg.wranglerEnv) throw new Error("A named environment requires a Wrangler configuration.");
  const entries = ["src/index.ts", "src/index.js", "src/index.mjs", "index.ts", "index.js", "index.mjs"]
    .filter(file => fs.existsSync(file));
  if (entries.length !== 1) throw new Error("Select a Worker with one index module or specify main in Wrangler.");
  fs.mkdirSync(dist);
  run("npm", ["exec", "--yes", "--package=esbuild@0.28.2", "--", "esbuild", confined(root, entries[0]),
    "--bundle", "--format=esm", "--platform=browser", "--conditions=workerd,worker",
    "--external:cloudflare:*", "--outfile=" + outfile]);
  fs.writeFileSync(path.join(home, "native.json"), JSON.stringify({
    compatibilityDate: new Date().toISOString().slice(0, 10), compatibilityFlags: [], vars: {},
  }));
} else {
  const file = confined(root, config);
  const tools = path.join(home, "tools");
  function loadWrangler(directory) {
    let manifest;
    try {
      manifest = require.resolve("wrangler/package.json", { paths: [directory] });
    } catch (error) {
      if (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return;
      throw error;
    }
    const version = require(manifest).version;
    if (version && !version.startsWith("4.")) return;
    const api = require(path.dirname(manifest));
    if (typeof api.experimental_readRawConfig === "function" && typeof api.unstable_readConfig === "function")
      return { api, manifest };
  }
  let tool = loadWrangler(root);
  if (!tool) {
    run("npm", ["install", "--prefix", tools, "wrangler@4.173.1"]);
    tool = loadWrangler(tools);
  }
  if (!tool) throw new Error("The installed Wrangler does not support Worker configuration parsing.");
  const { api: wrangler, manifest: modulePath } = tool;
  const args = { config: file, env: cfg.wranglerEnv };
  const { rawConfig: raw } = wrangler.experimental_readRawConfig(args);
  if (args.env && !Object.hasOwn(raw.env || {}, args.env)) throw new Error("Unknown Wrangler environment: " + args.env);
  const selected = args.env ? raw.env[args.env] : {};
  // Only import settings the managed publisher can reproduce. In particular,
  // never publish a Worker silently missing its storage or trigger bindings.
  const supported = new Set(${JSON.stringify(WORKER_BUILD_KEYS)});
  const scoped = new Set(${JSON.stringify(WORKER_ENV_BINDINGS)});
  const storage = ${JSON.stringify(WORKER_STORAGE)};
  const pending = new Map((cfg.storage || []).map(row => [row.binding, row]));
  const declared = args.env ? selected : raw;
  const eventKeys = ${JSON.stringify(WORKER_EVENT_KEYS)};
  const events = {};
  for (const key of eventKeys) {
    const value = Object.hasOwn(declared, key) || scoped.has(key) ? declared[key] : raw[key];
    if (value !== undefined) events[key] = value;
  }
  if (!require("node:util").isDeepStrictEqual(JSON.parse(JSON.stringify(events)), cfg.events || {}))
    throw new Error("Review the Worker queues, Durable Objects and schedules before deploying.");
  for (const section of [raw, selected]) {
    for (const key of Object.keys(section)) {
      if (eventKeys.includes(key) || (section === raw && args.env && scoped.has(key))) continue;
      if (section === declared && Object.hasOwn(storage, key)) {
        const fields = storage[key];
        const rows = section[key];
        if (!Array.isArray(rows) || !rows.length) throw new Error("Invalid " + key + " declaration.");
        for (const row of rows) {
          const approved = pending.get(row?.binding);
          if (!approved || approved.kind !== fields.kind ||
              (fields.id && approved.sourceId !== row[fields.id]) ||
              (fields.name && approved.sourceName !== row[fields.name]) ||
              Object.keys(row).some(k => !["binding", fields.id, fields.name, ...fields.local].includes(k)))
            throw new Error("Review " + key + " storage bindings before deploying.");
          pending.delete(row.binding);
        }
        continue;
      }
      if (!supported.has(key)) throw new Error("Unsupported managed Worker setting: " + key + ". No Worker was published.");
    }
  }
  if (pending.size) throw new Error("Approved storage bindings are missing from the selected Wrangler environment.");
  const resolved = wrangler.unstable_readConfig(args, { hideWarnings: true });
  if (!resolved.main || !resolved.compatibility_date) throw new Error("Set main and compatibility_date in Wrangler.");
  confined(root, resolved.main);
  const assets = resolved.assets;
  let directory;
  if (assets) {
    for (const key of Object.keys(assets)) if (!${JSON.stringify(WORKER_ASSET_KEYS)}.includes(key))
      throw new Error("Unsupported Worker assets setting: " + key);
    if (typeof assets.directory !== "string" || !assets.directory.trim())
      throw new Error("Set assets.directory to a dedicated public assets directory.");
    directory = confined(root, assets.directory);
    if (directory === root) throw new Error("Select a dedicated public assets directory.");
  }
  const observability = selected.observability ?? raw.observability;
  const settings = {
    compatibilityDate: resolved.compatibility_date, compatibilityFlags: resolved.compatibility_flags,
    vars: resolved.vars, assets, directory, observability,
  };
  env.WRANGLER_LOG = "error";
  fs.mkdirSync(dist);
  run("node", [path.join(path.dirname(modulePath), "bin/wrangler.js"), "deploy", "--dry-run",
    "--config", file, "--outdir", dist, ...(resolved.name ? [] : ["--name", "openship-preview"]),
    ...(args.env ? ["--env", args.env] : [])]);
  // --outfile emits the whole multipart upload. --outdir gives us the
  // individual modules so OpenShip alone can construct the upload metadata.
  const entries = fs.readdirSync(dist).filter(name => /\.m?js$/.test(name));
  if (entries.length !== 1) throw new Error("Expected a single bundled Worker entry module.");
  settings.mainModule = entries[0];
  fs.writeFileSync(path.join(home, "native.json"), JSON.stringify(settings));
}
`;
