/**
 * Download + verify + extract the arch-independent CLI payload for `openship
 * update` (tarball installs) without changing the active version. The
 * payload (dist/ + node_modules/ + package.json) is built once by
 * build/stage-cli-payload.ts and published as openship-cli-<tag>.tar.gz; the
 * launcher runs cli/current/dist/index.js under Node.
 *
 * Mirrors lib/dashboard.ts's fail-closed verify + `tar -xzf` + `.extracted`
 * marker, but installs under ~/.openship/cli/<tag>/ (a live run target, not the
 * cache) so the current symlink can be repointed atomically on update.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { downloadToFile, parseSha256 } from "./cache";
import { assetUrl, expectedSha256, fetchSidecar } from "./github-releases";
import { OS_DIR } from "./paths";

export const CLI_DIR = join(OS_DIR, "cli");

export interface CliPayload {
  tag: string;
  /** ~/.openship/cli/<tag> */
  dir: string;
  /** dist/index.js the launcher execs. */
  entry: string;
}

function assetName(tag: string): string {
  return `openship-cli-${tag}.tar.gz`;
}

/** The previous target is a better rollback candidate than an arbitrary recent download. */
export function prunePayloads(active: string, previous?: string): void {
  if (!previous || previous === active) return;
  for (const entry of readdirSync(CLI_DIR, { withFileTypes: true })) {
    const dir = join(CLI_DIR, entry.name);
    if (entry.isDirectory() && /^v\d/.test(entry.name) && entry.name !== active
      && entry.name !== previous && existsSync(join(dir, ".extracted"))) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Validate extracted contents before admitting the payload to the version cache.
 * OPENSHIP_CLI_ASSET_URL overrides the download source (its `.sha256` sidecar is
 * fetched alongside) so a staged tarball installs without a published release.
 */
export async function ensureCliPayload(
  resolved: string,
  verify: (entry: string) => void,
): Promise<CliPayload> {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(resolved)) throw new Error("Invalid CLI release tag");
  const dir = join(CLI_DIR, resolved);
  const entry = join(dir, "dist", "index.js");
  const marker = join(dir, ".extracted");

  if (existsSync(marker) && existsSync(entry)) {
    verify(entry);
    return { tag: resolved, dir, entry };
  }

  mkdirSync(CLI_DIR, { recursive: true });
  const stage = mkdtempSync(join(CLI_DIR, ".payload-"));
  try {
    const name = assetName(resolved);
    const override = process.env.OPENSHIP_CLI_ASSET_URL?.trim();
    const url = override || assetUrl(resolved, name);
    const tarball = join(stage, name);
    const { sha256 } = await downloadToFile(url, tarball);
    const expected = override
      ? parseSha256((await fetchSidecar(`${url}.sha256`)) ?? "")
      : await expectedSha256(resolved, name);
    if (!expected) throw new Error(`No .sha256 sidecar for ${name}; refusing to install an unverified CLI payload.`);
    if (expected !== sha256) throw new Error(`CLI payload checksum mismatch (expected ${expected}, got ${sha256}).`);

    const untar = spawnSync("tar", ["-xzf", tarball, "-C", stage], { stdio: "inherit" });
    if (untar.status !== 0) throw new Error("Failed to extract the CLI payload (is `tar` available?).");
    rmSync(tarball);
    if (!existsSync(join(stage, "dist", "index.js"))) throw new Error("CLI payload is missing dist/index.js.");
    verify(join(stage, "dist", "index.js"));
    writeFileSync(join(stage, ".extracted"), resolved + "\n");
    renameSync(stage, dir);
    return { tag: resolved, dir, entry };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
