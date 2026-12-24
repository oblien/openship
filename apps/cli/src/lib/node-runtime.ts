/**
 * Prepare a verified, versioned Node without changing a running installation.
 * The CLI updater binds it to a payload at activation. The npm bootstrap reuses
 * compatible runtimes directly from the same cache.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { downloadToFile } from "./cache";
import { OS_DIR } from "./paths";

// Managed installs prefer a runtime with Node's KEM APIs (24.7+). Older
// npm/SDK runtimes can still connect to servers offering traditional SSH.
export const NODE_MAJOR = 24;
const NODE_PROBE = 'process.exit(typeof require("node:crypto").encapsulate === "function" ? 0 : 1)';
const NODE_DIST = "https://nodejs.org/dist";

const RUNTIME_DIR = join(OS_DIR, "runtime");

export interface NodeRuntime {
  /** `node` (system, on PATH) or an absolute path to the vendored binary. */
  node: string;
  source: "system" | "vendored";
}

/** Bind a release to a sibling runtime by directory name, so moving OPENSHIP_HOME still works. */
export function runtimeBinding(runtime: NodeRuntime): string {
  if (runtime.source === "system") return "system";
  // The distribution contains bin/node on POSIX and node.exe at its root on Windows.
  return basename(resolve(runtime.node, process.platform === "win32" ? ".." : "../.."));
}

function nodeDistOs(): string {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "linux") return "linux";
  if (process.platform === "win32") return "win";
  throw new Error(`Unsupported platform for vendored Node: ${process.platform}`);
}
function nodeDistArch(): string {
  if (process.arch === "x64") return "x64";
  if (process.arch === "arm64") return "arm64";
  throw new Error(`Unsupported arch for vendored Node: ${process.arch}`);
}

export function supportsManagedRuntime(bin: string): boolean {
  return spawnSync(bin, ["-e", NODE_PROBE], { stdio: "ignore" }).status === 0;
}

function nodeIn(dir: string): string {
  return process.platform === "win32" ? join(dir, "node.exe") : join(dir, "bin", "node");
}

export function cachedRuntime(): string | undefined {
  if (!existsSync(RUNTIME_DIR)) return;
  // Only reuse fully published installations for this OS and architecture.
  const suffix = "-" + nodeDistOs() + "-" + nodeDistArch();
  const versions = readdirSync(RUNTIME_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^node-v\d+\.\d+\.\d+-/.test(entry.name) && entry.name.endsWith(suffix))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const name of versions) {
    const node = nodeIn(join(RUNTIME_DIR, name));
    if (supportsManagedRuntime(node)) return node;
  }
}

/** Newest release on the managed Node line, preferring LTS. */
async function resolveLatestNode(): Promise<string> {
  const res = await fetch(`${NODE_DIST}/index.json`, {
    headers: { "User-Agent": "openship-cli" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Node dist index lookup failed: HTTP ${res.status}`);
  const rows = (await res.json()) as Array<{ version: string; lts: string | false }>;
  const prefix = `v${NODE_MAJOR}.`;
  const row =
    rows.find((r) => r.version.startsWith(prefix) && r.lts) ??
    rows.find((r) => r.version.startsWith(prefix));
  if (!row) throw new Error(`No Node ${NODE_MAJOR}.x release found on nodejs.org`);
  return row.version;
}

/** Extract into a private sibling, probe it, then publish the complete directory. */
async function fetchVendoredNode(onLog?: (m: string) => void): Promise<string> {
  const ver = await resolveLatestNode();
  if (!/^v\d+\.\d+\.\d+$/.test(ver)) throw new Error("Invalid Node distribution version");
  const id = `node-${ver}-${nodeDistOs()}-${nodeDistArch()}`;
  const name = id + (process.platform === "win32" ? ".zip" : ".tar.gz");
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const stage = mkdtempSync(join(RUNTIME_DIR, ".node-"));
  try {
    const tarball = join(stage, name);
    onLog?.(`Fetching ${id} from nodejs.org…`);
    const { sha256 } = await downloadToFile(`${NODE_DIST}/${ver}/${name}`, tarball);
    const shaRes = await fetch(`${NODE_DIST}/${ver}/SHASUMS256.txt`, {
      headers: { "User-Agent": "openship-cli" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!shaRes.ok) throw new Error(`Node checksum list fetch failed: HTTP ${shaRes.status}`);
    const expected = (await shaRes.text()).split("\n")
      .map(line => line.trim().split(/\s+/))
      .find(([, file]) => file === name)?.[0]?.toLowerCase();
    if (expected !== sha256) throw new Error(`Node download checksum mismatch for ${name}`);

    // Windows ships bsdtar, which also supports the official zip distribution.
    const untar = spawnSync("tar", ["-xf", tarball, "-C", stage], { stdio: "inherit" });
    if (untar.status !== 0) throw new Error("Failed to extract the Node runtime.");
    const dir = join(stage, id);
    if (!supportsManagedRuntime(nodeIn(dir))) throw new Error("Downloaded Node failed the ML-KEM runtime check.");
    const target = join(RUNTIME_DIR, id);
    renameSync(dir, target);
    return nodeIn(target);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function ensureNodeRuntime(onLog?: (m: string) => void): Promise<NodeRuntime> {
  if (supportsManagedRuntime("node")) return { node: "node", source: "system" };
  return { node: cachedRuntime() ?? await fetchVendoredNode(onLog), source: "vendored" };
}
