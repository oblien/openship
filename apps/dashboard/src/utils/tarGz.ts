import { isUploadIgnoredPath, MAX_SOURCE_BYTES, MAX_SOURCE_ENTRIES } from "@repo/core";

/**
 * Build a gzipped tar (.tar.gz) Blob entirely in the browser from a folder the
 * user picked or dropped. Both Cloud and self-hosted deployments use the
 * authenticated upload session and the normal build pipeline.
 *
 * - Honors the shared source-ignore list (`isUploadIgnoredPath` from @repo/core)
 *   so `node_modules`, `.git`, build output, etc. never go over the wire.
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
function header(name: string, size: number, typeflag: "0" | "x", mtime: number): Uint8Array<ArrayBuffer> {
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
  name: string;
  entries: FolderFile[];
}

function skip(path: string) {
  return isUploadIgnoredPath(path) || /(^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.DS_Store|\.ssh)(?:\/|$)/i.test(path);
}

/** Check limits before reading file contents into the in-browser tar. */
function folder(name: string) {
  const entries: FolderFile[] = [];
  let bytes = 0;
  return {
    selection: { name, entries },
    add(path: string, file: File) {
      bytes += file.size;
      if (bytes > MAX_SOURCE_BYTES || entries.length >= MAX_SOURCE_ENTRIES) throw new RangeError();
      entries.push({ path, file });
    },
  };
}

/** Folder inputs include the root in webkitRelativePath. Keep every child path. */
export function collectFolderFiles(files: FileList | File[]): FolderSelection {
  const root = files[0]?.webkitRelativePath?.split("/")[0] ?? "";
  const result = folder(root);
  for (const file of Array.from(files)) {
    const path = file.webkitRelativePath?.slice(root.length + 1);
    if (!root || !path || !file.webkitRelativePath.startsWith(root + "/")) throw new TypeError();
    if (!skip(path)) result.add(path, file);
  }
  return result.selection;
}

/** Read drag items synchronously while the browser grants access. A directory
 * reader returns batches (often 100 entries), including a final empty batch. */
export async function readDroppedSource(transfer: DataTransfer): Promise<FolderSelection | File> {
  const items = Array.from(transfer.items).filter(item => item.kind === "file");
  const entry = items[0]?.webkitGetAsEntry?.();
  if (!entry?.isDirectory) {
    if (transfer.files[0]?.webkitRelativePath) return collectFolderFiles(transfer.files);
    if (transfer.files.length === 1) return transfer.files[0]!;
    throw new TypeError();
  }
  if (items.length !== 1) throw new TypeError();
  const result = folder(entry.name);
  const directories = [{ directory: entry as FileSystemDirectoryEntry, prefix: "" }];
  while (directories.length) {
    const { directory, prefix } = directories.pop()!;
    const reader = directory.createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) {
        const path = prefix + child.name;
        if (skip(path)) continue;
        if (child.isDirectory) directories.push({ directory: child as FileSystemDirectoryEntry, prefix: path + "/" });
        else {
          const file = await new Promise<File>((resolve, reject) => (child as FileSystemFileEntry).file(resolve, reject));
          result.add(path, file);
        }
      }
    }
  }
  return result.selection;
}

/** Only the archive path changes. Never parse or execute dropped HTML in the dashboard. */
export function htmlSite(file: File): FolderSelection {
  if (!/\.html?$/i.test(file.name) || !file.size) throw new TypeError();
  const site = folder(file.name.replace(/\.html?$/i, "") || "site");
  site.add("index.html", file);
  return site.selection;
}

/** Keep file-backed Blob parts so packing a large folder doesn't first copy
 * every source file into JS memory. */
function buildTarParts(entries: FolderFile[]): BlobPart[] {
  const parts: BlobPart[] = [];
  const zero = new Uint8Array(BLOCK);

  for (const { path, file } of entries) {
    const mtime = Math.floor((file.lastModified || 0) / 1000);
    const nameBytes = enc.encode(path).length;

    if (nameBytes > 100) {
      const body = enc.encode(paxRecord("path", path));
      parts.push(header("PaxHeader", body.length, "x", mtime));
      parts.push(body);
      const bodyPad = pad(body.length);
      if (bodyPad) parts.push(new Uint8Array(bodyPad));
      // Real entry: name is a best-effort truncation; tar uses the PAX path.
      parts.push(header(path.slice(-100), file.size, "0", mtime));
    } else {
      parts.push(header(path, file.size, "0", mtime));
    }

    parts.push(file);
    const dataPad = pad(file.size);
    if (dataPad) parts.push(new Uint8Array(dataPad));
  }

  // Two zero blocks terminate the archive.
  parts.push(zero, new Uint8Array(BLOCK));
  return parts;
}

/** Pack exactly the paths shown in the review. */
export async function buildFolderTarGz(entries: FolderFile[]): Promise<Blob> {
  if (entries.length === 0) {
    throw new Error("No files to upload after filtering — is the folder empty?");
  }
  const tar = new Blob(buildTarParts(entries), { type: "application/x-tar" });
  const gz = tar.stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(gz).blob();
}
