import { createHash } from "node:crypto";
import { copyFile, mkdtemp, lstat, mkdir, readFile, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { reportCaughtError } from "@repo/core/diagnostics";
import { ValidationError } from "@repo/contracts";
import type { PreparedArtifact, UploadedArtifact } from "./artifacts/prepare";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function publishRoot() {
  return process.env.OPENSHIP_DATA_DIR ?? join(homedir(), ".openship");
}

export async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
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

const bucketPath = (root: string, id: string) => resolve(root, "published-apps", key(id));

export async function publishBucket(root: string, id: string, create = false) {
  const bucket = bucketPath(root, id);
  const base = dirname(bucket);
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

function ownsContext(bucket: string, context: string, digest: string) {
  const name = basename(dirname(context));
  return release.test(name) && name.startsWith(digest + "-") && context === join(bucket, name, "context");
}

/** Recognize only a server-issued context in this project's private store.
 * Integrity and ownership are checked before reading it, even on pin fallback. */
export function isPublishContext(id: string, context: string, digest: string) {
  return ownsContext(bucketPath(publishRoot(), id), context, digest);
}

/** Only delete children enumerated in our private bucket. Snapshot paths
 * are keep references, never deletion targets. Caller holds the project lock. */
export async function reclaimPublishes(root: string, id: string, references: readonly {
  localPath?: string; uploadedArtifact?: { digest: string };
}[]) {
  const bucket = await publishBucket(root, id);
  if (!bucket) return 0;
  const keep = new Set<string>();
  for (const ref of references) {
    if (ref.uploadedArtifact && !ref.localPath) return 0;
    if (!ref.localPath) continue;
    const path = resolve(ref.localPath);
    if (ref.uploadedArtifact && !ownsContext(bucket, path, ref.uploadedArtifact.digest)) return 0;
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

// Sessions expire after an hour. Promote only admitted artifacts to a private
// project cache, with the original ZIP outside the Docker build context.
export async function retainPublish(root: string, projectId: string, staging: string, { artifact, dockerfile }: PreparedArtifact) {
  const parent = (await publishBucket(root, projectId, true))!;
  const directory = await mkdtemp(join(parent, artifact.digest + "-"));
  try {
    await copyFile(join(staging, "publish.zip"), join(directory, "publish.zip"));
    const context = join(directory, "context");
    await mkdir(context);
    await writeFile(join(context, "Dockerfile"), dockerfile, { flag: "wx", mode: 0o600 });
    await copyFile(join(staging, "publish.tar.gz"), join(context, "publish.tar.gz"));
    await verifyPublish(root, projectId, context, artifact);
    return context;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Verify against the immutable admission receipt, independent of future adapter versions. */
export async function verifyPublish(root: string, id: string, context: string | undefined, app: UploadedArtifact) {
  const bucket = await publishBucket(root, id);
  const invalid = new ValidationError("Retained artifact is missing or changed. Upload the ZIP again.");
  if (!bucket || !context || !ownsContext(bucket, context, app.digest) ||
      !await directory(dirname(context)) || !await directory(context)) throw invalid;
  const files = await readdir(context);
  if (files.length !== 2) throw invalid;
  const check = async (path: string, digest: string) => {
    if (!(await lstat(path)).isFile() || await sha256(path) !== digest) throw invalid;
  };
  try {
    await Promise.all([
      check(join(dirname(context), "publish.zip"), app.digest),
      check(join(context, "publish.tar.gz"), app.payloadDigest),
      check(join(context, "Dockerfile"), app.recipeDigest),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw invalid;
    throw error;
  }
}

/** An insert can commit before a later build-session write fails. Only
 * reclaim our fresh directory when the deployment is known to be absent. */
export async function admitPublish<T>(input: {
  root: string;
  projectId: string;
  staging: string;
  app: PreparedArtifact;
  queue(context: string): Promise<T>;
  referenced(): Promise<boolean>;
}): Promise<T> {
  const context = await retainPublish(input.root, input.projectId, input.staging, input.app);
  try {
    return await input.queue(context);
  } catch (error) {
    try {
      if (!(await input.referenced())) await rm(dirname(context), { recursive: true, force: true });
    } catch (cleanupError) {
      reportCaughtError(cleanupError, "platform/publish-store");
    }
    throw error;
  }
}
