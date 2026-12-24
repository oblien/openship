import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RELEASE_VERSION_PATTERN, ValidationError } from "@repo/core";

function cacheChild(parent: string, key: string): string {
  const root = resolve(parent);
  const target = resolve(root, key);
  if (!RELEASE_VERSION_PATTERN.test(key) || dirname(target) !== root) {
    throw new ValidationError("Invalid release cache key.");
  }
  return target;
}

export function releaseCacheDir(
  name: string,
  dataDir = process.env.OPENSHIP_DATA_DIR ?? join(homedir(), ".openship"),
) {
  return cacheChild(dataDir, `${name}-dist`);
}

/** Every lookup (including an already cached or concurrent download) goes
 * through the same direct-child check. The data root is operator configured. */
export function releaseCacheEntry(cacheDir: string, tag: string) {
  const target = cacheChild(cacheDir, tag);
  const parent = lstatSync(cacheDir, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory())
    throw new ValidationError("Invalid release cache directory.");
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new ValidationError("Invalid release cache entry.");
  return { target, exists: !!entry };
}

export function isProjectReleasePath(projectId: string, version: string, path: string) {
  if (!RELEASE_VERSION_PATTERN.test(version)) return false;
  const { target } = releaseCacheEntry(releaseCacheDir(projectId), `v${version}`);
  return path === target;
}
