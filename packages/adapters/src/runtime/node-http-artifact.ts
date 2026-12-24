// Executed by Node in the build environment, where the repository and its compiled files exist.
import { NODE_OUTPUT_PREPARER } from "./node-output";

export const NODE_HTTP_ARTIFACT_SCRIPT = String.raw`
const fs = require("node:fs/promises");
const path = require("node:path");
const options = JSON.parse(process.argv[1]);
async function resolveArtifact() {
  const root = process.cwd();
  const fromProject = async (entry) => {
    if (typeof entry !== "string" || !/\.[cm]?js$/.test(entry) || path.isAbsolute(entry) || entry.split("/").includes("..")) return;
    const file = path.resolve(root, entry);
    try {
      if ((await fs.stat(file)).isFile()) return { bundleDir: root, entrypoint: path.relative(root, file) };
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  };
  const recipe = options.recipe;
  if (options.entrypoint) {
    const explicit = await fromProject(options.entrypoint);
    // Also prepare assets for a manually selected traced server.
    const traced = recipe?.kind === "nextjs" && options.entrypoint.startsWith(recipe.directory + "/standalone/");
    if (explicit && !traced) return explicit;
    // Earlier versions saved index.js even when no entry file had been chosen.
    if (!traced && !(recipe && options.entrypoint === "index.js")) throw new Error("Startup file is missing: " + options.entrypoint);
  }
  let pkg = {};
  try { pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const command = options.startCommand?.trim();
  // Resolve a package script by name without executing its shell command.
  const script = /^(?:npm|pnpm|yarn|bun)(?: run(?:-script)?)? ([\w:-]+)(?:\s+--\s+(.+))?$/.exec(command || "");
  const scriptBody = script && pkg.scripts?.[script[1]];
  const start = (scriptBody ? [scriptBody, script[2]].filter(Boolean).join(" ") : command || pkg.scripts?.start)?.trim();
  const nodeCommand = /^node\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))$/.exec(start || "");
  const nodeEntry = nodeCommand && (nodeCommand[1] || nodeCommand[2] || nodeCommand[3]);
  // Lambda supplies the listening address. A normal Next CLI start, including
  // host/port flags, uses the same generated server as an unqualified start.
  const nextStart = /^(?:NODE_ENV=production\s+)?next\s+start(?:\s+(?:-p|--port|-H|--hostname)(?:=|\s+)(?:"[\w.$:{}-]+"|'[\w.$:{}-]+'|[\w.$:{}-]+))*$/;
  const tracedStart = recipe?.kind === "nextjs" && nodeEntry &&
    path.normalize(nodeEntry).startsWith(path.normalize(recipe.directory + "/standalone/"));
  const genericDefault = recipe?.kind === "nextjs" && options.stack === "node" &&
    nodeEntry === "index.js" && !(await fromProject(nodeEntry)) && nextStart.test(pkg.scripts?.start || "next start");
  if (recipe && (!start || start === recipe.defaultStartCommand || options.entrypoint ||
      (recipe.kind === "nextjs" && nextStart.test(start)) || tracedStart || genericDefault)) {
    const plan = await (${NODE_OUTPUT_PREPARER})({ ...recipe, projectDir: root }, fs, path);
    if (!plan) throw new Error("Missing framework server output in " + recipe.directory + ". For Next.js SSR use standalone output. Static exports use the static destination.");
    if (options.entrypoint && options.entrypoint !== "index.js" &&
        path.resolve(root, options.entrypoint) !== path.resolve(plan.bundleDir, plan.entrypoint)) {
      throw new Error("The selected entry file differs from the built framework server.");
    }
    if (tracedStart && !options.entrypoint && path.resolve(root, nodeEntry) !== path.resolve(plan.bundleDir, plan.entrypoint))
      throw new Error("The configured start command points to a different standalone server than the Next.js build.");
    return { bundleDir: plan.bundleDir, entrypoint: plan.entrypoint, assets: plan.assets };
  }
  if (start) {
    const entry = nodeEntry && await fromProject(nodeEntry);
    if (entry) return entry;
    throw new Error("Cannot resolve the Node start command to a compiled HTTP server. Choose a Startup file in the deployment destination.");
  }
  for (const candidate of [pkg.main, "index.js", "server.js"]) {
    const artifact = await fromProject(candidate);
    if (artifact) return artifact;
  }
  throw new Error("No compiled Node HTTP server was found. Choose a Startup file in the deployment destination.");
}
resolveArtifact().then(artifact => process.stdout.write(JSON.stringify(artifact))).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
`;
