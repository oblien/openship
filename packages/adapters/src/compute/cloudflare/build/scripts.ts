import { NODE_HTTP_ARTIFACT_SCRIPT } from "../../../runtime/node-http-artifact";
import { nativeBundle } from "./native";

export type WorkerBuildKind = "static" | "node" | "vinext" | "opennext" | "native" | "cf";

// These scripts run in separate Docker exec sessions. Embedded JS stays
// independent of any transpiler and works in the compiled desktop binary.
const prelude = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const cfg = JSON.parse(fs.readFileSync(0, "utf8"));
const home = process.cwd();
const source = path.resolve("source");
function confined(dir, name) {
  const full = fs.realpathSync(path.resolve(dir, name));
  if (full !== dir && !full.startsWith(dir + path.sep)) throw new Error("Build path escapes its project.");
  return full;
}
const root = confined(source, cfg.root || ".");
process.chdir(root);
const pkg = () => fs.existsSync("package.json") ? JSON.parse(fs.readFileSync("package.json", "utf8")) : {};
const env = {
  ...process.env, CI: "true", NEXT_TELEMETRY_DISABLED: "1", WRANGLER_SEND_METRICS: "false",
  WRANGLER_HIDE_BANNER: "true", npm_config_audit: "false", npm_config_fund: "false", ...cfg.env,
  PATH: [root + "/node_modules/.bin", source + "/node_modules/.bin", home + "/tools/node_modules/.bin", process.env.PATH].join(":"),
};
function run(cmd, args) {
  const res = spawnSync(cmd, args, { env, stdio: ["ignore", "inherit", "inherit"] });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status || 1);
}
const command = value => run("bash", ["-eo", "pipefail", "-c", value]);
`;

export const probe =
  prelude +
  String.raw`
const p = pkg();
const dependencies = { ...p.devDependencies, ...p.dependencies };
let kind = cfg.stack === "cloudflare-worker"
  ? (fs.existsSync("cloudflare.config.ts") ? "cf" : "native")
  : cfg.kind;
if (kind === "node" && (cfg.stack === "nextjs" || dependencies.next || dependencies.vinext)) {
  kind = dependencies["@opennextjs/cloudflare"] && !dependencies.vinext ? "opennext" : "vinext";
}
process.stdout.write(kind);
`;

export const install =
  prelude +
  String.raw`
const previous = pkg();
const hasVinext = previous.dependencies?.vinext || previous.devDependencies?.vinext;
const migrate = cfg.kind === "vinext" && !hasVinext;
const install = cfg.install.trim();
const npmInstall = /^npm (?:i|install)(?:\s|$)/.test(install);
for (const [manager, version] of [["pnpm", "10"], ["bun", "1.3.1"]]) {
  if (new RegExp("\\b" + manager + "\\b").test(install + " " + cfg.build))
    run("npm", ["install", "--prefix", home + "/tools", manager + "@" + version]);
}
// Preserve frozen-lockfile installs. Standard npm installs can include the
// generated adapter dependencies in their single install on this checkout.
if (install && !(npmInstall && migrate)) command(install);
if (migrate) {
  console.log("Checking Next.js compatibility and preparing vinext in the temporary checkout");
  run("npm", ["exec", "--yes", "--package=vinext@1.4.8", "--", "vinext", "init", "--platform=cloudflare",
    "--name=openship-worker", "--cdn-cache=none", "--data-cache=none", "--image-optimization=cloudflare-images",
    "--no-prerender", "--no-warm-cache", "--no-install"]);
  const p = pkg();
  // Pin only the floating tool and peer versions introduced by vinext init.
  const pins = {
    vinext: "1.4.8", "@vinext/cloudflare": "1.5.1", cf: "1.1.0", "@cloudflare/vite-plugin": "2.0.3",
    "@vitejs/plugin-react": "6.3.1", "@vitejs/plugin-rsc": "0.5.41", "react-server-dom-webpack": "19.3.1",
    react: "19.3.1", "react-dom": "19.3.1",
  };
  for (const key of ["dependencies", "devDependencies"])
    for (const [name, spec] of Object.entries(p[key] || {}))
      if (Object.hasOwn(pins, name) && (spec === "latest" || spec === "^2.0.0-rc.0") && spec !== previous[key]?.[name])
        p[key][name] = pins[name];
  fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
  if (npmInstall) command(install);
  else if (/^pnpm\b/.test(install)) command("pnpm install --no-frozen-lockfile");
  else if (/^bun\b/.test(install)) command("bun install");
  else if (/^yarn\b/.test(install)) command("yarn install");
  else command("npm install");
}
`;

export const build =
  prelude +
  String.raw`
let build = cfg.build.trim();
if (cfg.kind === "vinext") {
  const p = pkg();
  // Preserve prebuild/postbuild and custom preparation steps. Only the
  // Next compiler changes. Existing vinext scripts can be selected directly.
  const convert = value => value.replace(/\bnext\s+build(?:\s+--(?:turbo(?:pack)?|webpack))?\b/g, "vite build");
  if (p.scripts?.build) {
    p.scripts.build = convert(p.scripts.build);
    fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
  }
  build = convert(build) || "vite build";
}
if (cfg.kind === "opennext") env.NEXT_PRIVATE_STANDALONE = "1";
if (build) command(build);
if (cfg.kind === "opennext" && !fs.existsSync(".open-next/worker.js")) {
  run("opennextjs-cloudflare", ["build", ...(build ? ["--skipNextBuild"] : [])]);
}
`;

export const bundleNative = prelude + nativeBundle;

// cf evaluates TypeScript and build plugins only in the disposable container.
// The CLI never receives publication credentials or the selected account.
export const bundleCli =
  prelude +
  String.raw`
confined(root, "cloudflare.config.ts");
// Prefer the nearest workspace installation, including intermediate roots.
let bin;
for (let dir = root; ; dir = path.dirname(dir)) {
  const candidate = path.join(dir, "node_modules/.bin/cf");
  if (fs.existsSync(candidate)) {
    bin = candidate;
    break;
  }
  if (dir === source || path.dirname(dir) === dir) break;
}
if (!bin) {
  // Never ask npm to resolve the application's workspace or catalog specifiers.
  const tools = path.join(home, "tools");
  run("npm", ["install", "--prefix", tools, "--ignore-scripts", "cf@1.1.0", "wrangler@4.173.1"]);
  bin = path.join(tools, "node_modules/.bin/cf");
  // ESM config imports such as cf/config do not use NODE_PATH. Make the
  // fallback visible only inside the disposable checkout, preserving local packages.
  fs.mkdirSync("node_modules", { recursive: true });
  const deps = confined(root, "node_modules");
  for (const pkg of ["cf", "wrangler"]) {
    const target = path.join(deps, pkg);
    if (!fs.existsSync(target)) fs.symlinkSync(path.join(tools, "node_modules", pkg), target, "dir");
  }
  // cf selects its driver from package.json, even when Wrangler resolves.
  // Declare the fallback only in this container, after workspace installation.
  const project = pkg();
  const depsDeclared = { ...project.dependencies, ...project.devDependencies };
  if (!depsDeclared.wrangler && !depsDeclared["@cloudflare/vite-plugin"]) {
    project.devDependencies = { ...project.devDependencies, wrangler: "4.173.1" };
    if (fs.existsSync("package.json")) confined(root, "package.json");
    fs.writeFileSync("package.json", JSON.stringify(project));
  }
}
const directory = path.resolve(".cloudflare");
if (fs.existsSync(directory)) {
  confined(root, directory);
  const previous = path.join(directory, "output");
  if (fs.existsSync(previous)) fs.renameSync(previous, fs.mkdtempSync(home + "/old-output-") + "/output");
}
run(bin, ["build", ...(cfg.wranglerEnv ? ["--mode", cfg.wranglerEnv] : [])]);
`;

export const bundle =
  prelude +
  String.raw`
const dist = path.join(home, "compiled");
const scratch = fs.mkdtempSync(root + "/.openship-");
const next = cfg.kind === "opennext";
let main = ".open-next/worker.js";
if (!next) {
  const prepared = spawnSync("node", ["--input-type=commonjs", "-e", ` +
  JSON.stringify(NODE_HTTP_ARTIFACT_SCRIPT) +
  String.raw`,
    JSON.stringify({ entrypoint: cfg.entrypoint, startCommand: cfg.startCommand, stack: cfg.stack })],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (prepared.status !== 0) throw new Error("Could not resolve the Node HTTP startup file.");
  const entry = JSON.parse(prepared.stdout).entrypoint;
  const file = path.relative(scratch, confined(root, entry));
  console.log("Bundling the Node HTTP server at " + entry);
  fs.writeFileSync(scratch + "/port.mjs", 'process.env.PORT ??= ' + JSON.stringify(String(cfg.port || 3000)) + ';');
  main = path.join(scratch, "worker.mjs");
  fs.writeFileSync(main, 'import { httpServerHandler } from "cloudflare:node";\nimport "./port.mjs";\nimport ' +
    JSON.stringify(file) + ';\nexport default httpServerHandler({port: Number(process.env.PORT)});\n');
}
const config = scratch + "/wrangler.json";
fs.writeFileSync(config, JSON.stringify({
  name: "openship-worker", main: path.relative(scratch, main),
  compatibility_date: "2026-07-01",
  compatibility_flags: next ? ["nodejs_compat", "global_fetch_strictly_public"] : ["nodejs_compat"],
}));
run("npm", ["exec", "--yes", "--package=wrangler@4.173.1", "--", "wrangler", "deploy", "--dry-run", "--outdir", dist, "--config", config]);
`;

export const collect =
  prelude +
  String.raw`
const files = [], paths = [];
let total = 0;
// Use Git's own ignore rules inside the disposable builder. In particular,
// never send files excluded by .assetsignore to OpenShip for upload.
function assetList(dir) {
  const rules = path.join(dir, ".assetsignore");
  if (!fs.existsSync(rules)) return;
  if (!fs.lstatSync(rules).isFile()) throw new Error("Expected a regular .assetsignore file.");
  const gitDir = fs.mkdtempSync(path.join(home, "asset-index-"));
  run("git", ["init", "--bare", "--quiet", gitDir]);
  const result = spawnSync("git", ["--git-dir=" + gitDir, "--work-tree=" + dir,
    "ls-files", "-z", "--others", "--exclude-from=" + rules],
    { cwd: dir, encoding: "utf8", maxBuffer: 32 * 1024 ** 2 });
  if (result.status !== 0) throw new Error("Cannot apply .assetsignore to the build output.");
  return new Set(result.stdout.split("\0"));
}
function collect(dir, module, parent = "", allowed) {
  if (!module && !parent) allowed = assetList(dir);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    if ((name.startsWith(".") && name !== ".well-known") || name === "node_modules" || name === ".env" ||
        (module && (name === "README.md" || name.endsWith(".map") || name === "vinext-server.json"))) continue;
    const file = path.join(dir, name);
    const rel = parent + name;
    if (entry.isDirectory()) collect(file, module, rel + "/", allowed);
    else if (entry.isFile() && (!allowed || allowed.has(rel))) {
      const size = fs.statSync(file).size;
      total += size;
      if (size > 25 * 1024 ** 2) throw new Error("Cloudflare files must be at most 25 MiB: " + rel);
      if (files.length >= 22000 || total > 128 * 1024 ** 2) throw new Error("Cloudflare build output exceeds the OpenShip upload limits.");
      files.push({ path: rel, module, size });
      paths.push(file);
    }
  }
}
const manifest = { files };
if (cfg.kind === "cf") {
  const output = confined(root, ".cloudflare/output/v1");
  const read = (dir, name) => {
    const file = confined(dir, name);
    if (fs.statSync(file).size > 2 * 1024 ** 2) throw new Error("Cloudflare configuration is too large.");
    return JSON.parse(fs.readFileSync(file, "utf8"));
  };
  const workers = confined(output, "workers");
  if (fs.readdirSync(workers).length !== 1 || !fs.existsSync(path.join(workers, "default"))) {
    process.stdout.write(JSON.stringify({ multipleWorkers: true }) + "\n");
    process.exit(0);
  }
  const worker = confined(workers, "default");
  const assets = fs.existsSync(path.join(worker, "assets"));
  manifest.cli = { root: read(output, "config.json"), worker: read(worker, "worker.config.json"), assets };
  manifest.mainModule = manifest.cli.worker.manifest?.mainModule;
  collect(confined(worker, "bundle"), true);
  if (assets) collect(confined(worker, "assets"), false);
} else if (cfg.kind === "vinext") {
  const output = confined(root, ".cloudflare/output");
  const versions = fs.readdirSync(output).filter(name => /^v\d+$/.test(name));
  if (versions.length !== 1 || !["v1", "v0"].includes(versions[0])) throw new Error("Unsupported Cloudflare Build Output version.");
  const worker = confined(output, versions[0] + "/workers/default");
  const config = JSON.parse(fs.readFileSync(confined(worker, "worker.config.json"), "utf8"));
  const extra = Object.keys(config.env || {}).filter(name => !["IMAGES","ASSETS"].includes(name));
  if (extra.length) throw new Error("Unsupported vinext bindings: " + extra.join(", "));
  manifest.mainModule = config.manifest?.mainModule;
  manifest.compatibilityDate = config.compatibilityDate;
  collect(confined(worker, "bundle"), true);
  collect(confined(worker, "assets"), false);
} else if (cfg.kind === "native") {
  const { directory, mainModule, ...settings } = JSON.parse(fs.readFileSync(path.join(home, "native.json"), "utf8"));
  manifest.mainModule = mainModule || "worker.js";
  manifest.native = settings;
  collect(confined(home, "compiled"), true);
  if (directory) {
    const dir = confined(root, directory);
    if (dir === root) throw new Error("Use a dedicated assets directory.");
    collect(dir, false);
    if (!files.some(file => !file.module)) throw new Error("The Worker assets directory is empty.");
  }
} else if (cfg.kind === "static") {
  collect(confined(root, cfg.output || "."), false);
  manifest.spa = files.some(f => f.path === "index.html") && !files.some(f => f.path === "404.html") &&
    ["react", "vite", "vue", "angular", "svelte", "preact", "solidjs"].includes(cfg.stack);
} else {
  manifest.mainModule = "worker.js";
  collect(confined(home, "compiled"), true);
  if (cfg.kind === "opennext") collect(confined(root, ".open-next/assets"), false);
}
process.stdout.write(JSON.stringify(manifest) + "\n");
for (const file of paths) process.stdout.write(fs.readFileSync(file));
`;
