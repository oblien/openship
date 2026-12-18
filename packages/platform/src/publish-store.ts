import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function publishRoot() {
  return process.env.OPENSHIP_DATA_DIR ?? join(homedir(), ".openship");
}

const key = (id: string) => createHash("sha256").update(id).digest("hex");
const release = /^[0-9a-f]{64}-[A-Za-z0-9]{6}$/;

async function directory(path: string) {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function owner(bucket: string) {
  const marker = join(bucket, ".project");
  try {
    const info = await lstat(marker);
    if (!info.isFile() || info.size > 1024) return;
    return await readFile(marker, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function publishBucket(root: string, id: string, create = false) {
  const base = resolve(root, "published-apps");
  const bucket = join(base, key(id));
  for (const path of [base, bucket]) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await directory(path))) {
      if (create) throw new Error("Invalid publish storage directory");
      return;
    }
  }
  if (create) {
    try {
      await writeFile(join(bucket, ".project"), id, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (await owner(bucket) === id) return bucket;
  if (create) throw new Error("Cannot establish publish storage ownership");
}

/** Only delete children enumerated in our private bucket. Snapshot paths
 * are keep references, never deletion targets. Caller holds the project lock. */
export async function reclaimPublishes(root: string, id: string, references: readonly {
  localPath?: string; publishedApp?: { digest: string };
}[]) {
  const bucket = await publishBucket(root, id);
  if (!bucket) return 0;
  const keep = new Set<string>();
  for (const ref of references) {
    if (ref.publishedApp && !ref.localPath) return 0;
    if (!ref.localPath) continue;
    const path = resolve(ref.localPath);
    if (ref.publishedApp) {
      const name = basename(dirname(path));
      if (!release.test(name) || !name.startsWith(ref.publishedApp.digest + "-") ||
          path !== join(bucket, name, "context")) return 0;
    }
    keep.add(path);
  }
  let removed = 0;
  for (const item of await readdir(bucket, { withFileTypes: true })) {
    if (!item.isDirectory() || !release.test(item.name)) continue;
    const path = join(bucket, item.name);
    if (keep.has(join(path, "context"))) continue;
    await rm(path, { recursive: true, force: true });
    removed++;
  }
  return removed;
}

export async function publishOwners(root: string) {
  const base = resolve(root, "published-apps");
  const ids: string[] = [];
  if (!(await directory(base))) return ids;
  for (const item of await readdir(base, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^[a-f0-9]{64}$/.test(item.name)) continue;
    const id = await owner(join(base, item.name));
    if (id && key(id) === item.name) ids.push(id);
  }
  return ids;
}

/** Only a confirmed hard deletion can retire the ownership marker. Never
 * recursively remove a bucket that contains unrecognized files. */
export async function retirePublishBucket(root: string, id: string) {
  const bucket = await publishBucket(root, id);
  if (!bucket) return;
  await reclaimPublishes(root, id, []);
  const remaining = await readdir(bucket);
  if (remaining.length === 1 && remaining[0] === ".project") {
    await unlink(join(bucket, ".project"));
    await rmdir(bucket);
  }
}
