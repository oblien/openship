import { isPublicAssetPath, isUploadIgnoredPath, STATIC_SITE_MAX_FILES, staticSiteIssue, type StaticSiteIssue } from "@repo/core";

/**
 * Build a gzipped tar (.tar.gz) Blob entirely in the browser from a folder the
 * user picked via `<input webkitdirectory>` / drag-drop. Used by the
 * folder-upload deploy flow for both source projects and prebuilt sites.
 *
 * - Source uploads honor the shared source-ignore list. A public site needs
 *   every asset in the selected output folder, including build/ and vendor/.
 * - Long paths (>100 bytes) use a PAX extended header (`path=…`), the portable
 *   way GNU/BSD tar carries deep paths — so real-world nested projects pack
 *   correctly, not just shallow ones.
 * - gzip via the native `CompressionStream` (no dependency).
 */

const enc = new TextEncoder();
const BLOCK = 512;

function octal(value: number, fieldLen: number): Uint8Array {
  // Octal ASCII, zero-padded, NUL-terminated (fieldLen includes the NUL).
  return enc.encode(value.toString(8).padStart(fieldLen - 1, "0") + "\0");
}

function writeAscii(buf: Uint8Array, offset: number, str: string, max: number): void {
  buf.set(enc.encode(str).subarray(0, max), offset);
}

/** ustar header block (512 bytes) with a correct checksum. */
function header(name: string, size: number, typeflag: "0" | "x", mtime: number): Uint8Array {
  const h = new Uint8Array(BLOCK);
  writeAscii(h, 0, name, 100);
  h.set(octal(0o644, 8), 100); // mode
  h.set(octal(0, 8), 108); // uid
  h.set(octal(0, 8), 116); // gid
  h.set(octal(size, 12), 124); // size
  h.set(octal(mtime, 12), 136); // mtime
  for (let i = 148; i < 156; i++) h[i] = 0x20; // checksum field = spaces while summing
  h[156] = typeflag.charCodeAt(0);
  writeAscii(h, 257, "ustar", 6); // magic "ustar\0"
  h[263] = 0x30; // version "0"
  h[264] = 0x30; // version "0"

  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i]!;
  // Checksum: 6 octal digits, NUL, space.
  h.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  return h;
}

/** A PAX record: "<len> key=value\n", where <len> is the record's own byte length. */
function paxRecord(key: string, value: string): string {
  const rest = ` ${key}=${value}\n`;
  const restBytes = enc.encode(rest).length;
  let len = restBytes;
  while (String(len).length + restBytes !== len) {
    len = String(len).length + restBytes;
  }
  return String(len) + rest;
}

function pad(bytes: number): number {
  const rem = bytes % BLOCK;
  return rem === 0 ? 0 : BLOCK - rem;
}

export interface FolderFile {
  /** Repo-relative POSIX path (root folder segment already stripped). */
  path: string;
  file: File;
}

export interface FolderSelection {
  source: FolderFile[];
  site?: FolderFile[];
  issue?: StaticSiteIssue;
}

// Keep separate lists of references to the same browser Files. Do not read
// file contents until the user chooses which archive to pack.
function folderCollector(checkSite: boolean) {
  const source: FolderFile[] = [];
  const site: FolderFile[] = [];
  let issue: StaticSiteIssue | null = null;

  return {
    shouldRead(path: string) {
      // A pruned dependency or hidden directory disqualifies the entire site.
      // Never offer to publish a partial folder, even for a directory drop.
      if (checkSite && !issue && !isPublicAssetPath(path)) issue = { kind: "unsupported", path };
      return (checkSite && !issue) || !isUploadIgnoredPath(path);
    },
    add(entry: FolderFile) {
      if (!isUploadIgnoredPath(entry.path)) source.push(entry);
      if (!checkSite || issue) return;
      if (site.length >= STATIC_SITE_MAX_FILES) issue = { kind: "tooMany" };
      else site.push(entry);
    },
    finish(): FolderSelection {
      if (!checkSite || !source.some(({ path }) => path === "index.html")) return { source };
      issue ??= staticSiteIssue(site.map(({ path, file }) => ({ path, size: file.size })));
      return issue ? { source, issue } : { source, site };
    },
  };
}

/** Standalone pages use the same source and public-site validation as folders. */
export function collectHtmlFile(file: File, checkSite = false): FolderSelection {
  if (!/\.html?$/i.test(file.name) || !file.size) return { source: [] };
  const collector = folderCollector(checkSite);
  collector.add({ path: "index.html", file });
  return collector.finish();
}

/** Strip the root-folder segment from the directory picker's relative paths. */
export function collectFolderFiles(files: FileList | File[], checkSite = false): FolderSelection {
  const collector = folderCollector(checkSite);
  for (const file of Array.from(files)) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    // "myapp/src/index.ts" → "src/index.ts"
    const slash = rel.indexOf("/");
    const path = slash >= 0 ? rel.slice(slash + 1) : rel;
    if (path && collector.shouldRead(path)) collector.add({ path, file });
  }
  return collector.finish();
}

/** Dropped directories have no webkitRelativePath. Walk the entries before
 * packing, pruning the same ignored paths as the directory picker. */
export async function collectDroppedFolder(root: FileSystemDirectoryEntry, checkSite = false): Promise<FolderSelection> {
  const collector = folderCollector(checkSite);
  async function visit(directory: FileSystemDirectoryEntry, prefix: string) {
    const reader = directory.createReader();
    // Chromium returns at most 100 children per read.
    while (true) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) return;
      for (const entry of batch) {
        const path = prefix + entry.name;
        if (!collector.shouldRead(path)) continue;
        if (entry.isDirectory) {
          await visit(entry as FileSystemDirectoryEntry, path + "/");
        } else if (entry.isFile) {
          const file = await new Promise<File>((resolve, reject) =>
            (entry as FileSystemFileEntry).file(resolve, reject),
          );
          collector.add({ path, file });
        }
      }
    }
  }
  await visit(root, "");
  return collector.finish();
}

/** Build the uncompressed tar as an array of byte chunks. */
async function buildTarParts(entries: FolderFile[]): Promise<Uint8Array[]> {
  const parts: Uint8Array[] = [];
  const zero = new Uint8Array(BLOCK);

  for (const { path, file } of entries) {
    const data = new Uint8Array(await file.arrayBuffer());
    const mtime = Math.floor((file.lastModified || 0) / 1000);
    const nameBytes = enc.encode(path).length;

    if (nameBytes > 100) {
      const body = enc.encode(paxRecord("path", path));
      parts.push(header("PaxHeader", body.length, "x", mtime));
      parts.push(body);
      const bodyPad = pad(body.length);
      if (bodyPad) parts.push(new Uint8Array(bodyPad));
      // Real entry: name is a best-effort truncation; tar uses the PAX path.
      parts.push(header(path.slice(-100), data.length, "0", mtime));
    } else {
      parts.push(header(path, data.length, "0", mtime));
    }

    parts.push(data);
    const dataPad = pad(data.length);
    if (dataPad) parts.push(new Uint8Array(dataPad));
  }

  // Two zero blocks terminate the archive.
  parts.push(zero, new Uint8Array(BLOCK));
  return parts;
}

/** Pack the exact entries shown in the upload confirmation. */
export async function buildFolderTarGz(entries: FolderFile[]): Promise<Blob> {
  if (entries.length === 0) {
    throw new Error("No files to upload after filtering — is the folder empty?");
  }
  const parts = await buildTarParts(entries);
  // Cast: TS 5.9 types these as Uint8Array<ArrayBufferLike>, which the DOM
  // BlobPart (BufferSource) union doesn't structurally accept, though every
  // chunk here is ArrayBuffer-backed and valid at runtime.
  const tar = new Blob(parts as unknown as BlobPart[], { type: "application/x-tar" });
  const gz = tar.stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(gz).blob();
}
