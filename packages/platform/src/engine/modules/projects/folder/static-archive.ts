import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { create } from "tar";
import { AppError, STATIC_SITE_MAX_FILES, staticSiteIssue } from "@repo/core";

const invalid = () => new AppError(
  "Choose a built site with index.html at the root and only public browser assets.",
  400, "STATIC_SITE_INVALID",
);

/** Repack only the validated files. Never relay a caller's tar to the publisher. */
export async function staticArchive(root: string) {
  const entries: { path: string; size: number }[] = [];
  let visited = 0;
  async function walk(prefix: string) {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (++visited > STATIC_SITE_MAX_FILES * 3 || path.length > 512 ||
          entry.name.startsWith(".") || entry.name === "node_modules") throw invalid();
      if (entry.isDirectory()) {
        await walk(path + "/");
        continue;
      }
      if (!entry.isFile()) throw invalid();
      const stat = await lstat(join(root, path));
      if (!stat.isFile() || stat.nlink !== 1) throw invalid();
      entries.push({ path, size: stat.size });
      if (entries.length > STATIC_SITE_MAX_FILES)
        throw new AppError("Static sites can contain up to 1,000 files.", 413, "STATIC_SITE_FILE_LIMIT");
    }
  }
  await walk("");
  const issue = staticSiteIssue(entries);
  if (issue === "tooLarge") throw new AppError("Static sites can be up to 25 MB.", 413, "STATIC_SITE_SIZE_LIMIT");
  if (issue) throw invalid();

  const body = await buffer(create({
    cwd: root, gzip: true, portable: true, strict: true, follow: false, noDirRecurse: true,
    onWriteEntry(entry) { entry.mode = 0o644; },
  }, entries.map(({ path }) => `./${path}`)));
  return { body, files: entries.length, bytes: entries.reduce((total, file) => total + file.size, 0) };
}
