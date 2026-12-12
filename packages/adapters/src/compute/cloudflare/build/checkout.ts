/** The grant is delivered once over stdin to a clean exec, before any user
 * process runs. No credential files or provider tokens enter a build layer. */
export const checkout = String.raw`
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const source = JSON.parse(fs.readFileSync(0, "utf8"));
if (!URL.canParse(source.url)) throw new Error("Invalid checkout URL.");
const url = new URL(source.url);
if (url.protocol !== "https:" || url.username || url.password)
  throw new Error("Checkout requires a secure provider URL.");

function run(file, args, env = process.env) {
  const result = spawnSync(file, args, { env, encoding: "utf8", timeout: 120000, maxBuffer: 32 * 1024 ** 2 });
  if (result.status !== 0) throw new Error("Checkout failed");
  return result.stdout;
}

async function checkout() {
  if (source.method === "archive") {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120000) });
    if (!response.ok || !response.body) throw new Error("Download failed");
    let size = 0;
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        done(size > 128 * 1024 ** 2 ? new Error("Source archive exceeds 128 MiB.") : null, chunk);
      }
    }), fs.createWriteStream("source.zip", { flags: "wx" }));
    const stats = /^(\d+) files?, (\d+) bytes uncompressed/.exec(run("unzip", ["-Zt", "source.zip"]));
    if (!stats || Number(stats[1]) > 100000 || Number(stats[2]) > 1024 ** 3)
      throw new Error("Unsupported or oversized ZIP archive.");
    if (run("unzip", ["-Z1", "source.zip"]).trim().split("\n").some(p => p.startsWith("/") || p.split("/").includes("..")) ||
        /^l[rwx-]/m.test(run("unzip", ["-Zl", "source.zip"])))
      throw new Error("Unsafe archive paths.");
    run("unzip", ["-qq", "source.zip", "-d", "extract"]);
    fs.unlinkSync("source.zip");
    const entries = fs.readdirSync("extract", { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory()) throw new Error("Unexpected ZIP layout.");
    fs.renameSync("extract/" + entries[0].name, "source");
  } else if (source.method === "git" && /^[a-f0-9]{40}$/i.test(source.commit)) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (args, credentials = {}) => run("git", ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
      "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", ...args], { ...env, ...credentials });
    git(["init", "--quiet", "source"]);
    process.chdir("source");
    git(["fetch", "--quiet", "--no-tags", "--depth=1", "--", url.href, source.commit], source.auth ? {
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http." + url.href + ".extraHeader",
      GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from(source.auth.username + ":" + source.auth.token).toString("base64")
    } : {});
    if (git(["rev-parse", "FETCH_HEAD"]).trim() !== source.commit.toLowerCase()) throw new Error("Unexpected commit.");
    git(["checkout", "--quiet", "--detach", source.commit]);
  } else throw new Error("Invalid source grant.");
}
checkout().catch(() => { console.error("Could not check out the authorized commit. Check repository access and source archive size."); process.exitCode = 1; });
`;
