/** Validate untrusted source archives before extracting into an owned empty directory. */
import { createReadStream } from "node:fs";
import { posix } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { list, extract } from "tar";
import { ValidationError } from "@repo/contracts";
import { MAX_SOURCE_BYTES, MAX_SOURCE_ENTRIES } from "./source-files";

export function sourceByteLimit(limit = MAX_SOURCE_BYTES): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > limit ? new ValidationError("Source archive exceeds its size limit") : null, chunk);
    },
  });
}

function memberPath(path: string): string {
  if (!path || path.length > 4096 || /[\\\0:]/.test(path) || path.startsWith("/") || path.startsWith("~") || path.split("/").includes(".."))
    throw new ValidationError("Source archive contains an unsafe path");
  return posix.normalize(path).replace(/\/$/, "");
}

export async function extractSourceArchive(archive: string, destination: string): Promise<void> {
  let bytes = 0, count = 0;
  const members = new Map<string, string>();
  // Limit decompressed padding and metadata as well as member content.
  // Validate every header before extracting the immutable, private upload.
  const bounded = sourceByteLimit(MAX_SOURCE_BYTES + MAX_SOURCE_ENTRIES * 1024 + 16 * 1024 * 1024);
  try {
    await pipeline(createReadStream(archive), createGunzip(), bounded, async () => {
      // tar stops at the end marker. Keep the stream open to check padding,
      // the decompression limit and the gzip trailer before extraction.
      await list({
        input: bounded.iterator({ destroyOnReturn: false }),
        strict: true,
        maxMetaEntrySize: 1024 * 1024,
        onEntry(entry) {
          const path = memberPath(entry.path);
          if (++count > MAX_SOURCE_ENTRIES) throw new ValidationError("Source archive contains too many entries");
          if (!["File", "OldFile", "Directory", "Link"].includes(entry.type))
            throw new ValidationError("Source archives may contain only directories, files, and internal hard links");
          if (path === "." && entry.type !== "Directory") throw new ValidationError("Invalid archive root");
          if (members.has(path)) throw new ValidationError("Source archive contains duplicate paths");
          if (entry.type === "Link") {
            const type = members.get(memberPath(entry.linkpath ?? ""));
            if (type !== "File" && type !== "OldFile") throw new ValidationError("Source archive hard links must point to an earlier regular file");
          }
          if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new ValidationError("Invalid archive entry size");
          bytes += entry.size;
          if (bytes > MAX_SOURCE_BYTES) throw new ValidationError("Source exceeds the 300MB limit");
          members.set(path, entry.type);
        },
      });
      for await (const _chunk of bounded) { /* drain through the limit */ }
    });
    if (!members.size) throw new ValidationError("Source archive is empty");
    // Extraction applies tar's compression-ratio guard in addition to our
    // byte limits. Surface those archive errors as validation failures too.
    await extract({
      file: archive, cwd: destination, strict: true, preservePaths: false,
      preserveOwner: false, chmod: false, maxMetaEntrySize: 1024 * 1024,
      filter(_path, entry) { entry.mode = (entry.mode ?? 0o644) & 0o777; return true; },
    });
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    if ((error as { code?: string }).code === "Z_BUF_ERROR")
      throw new ValidationError("Source archive is incomplete or truncated. Retry the upload (maximum 300MB).");
    if (/^(?:TAR_|Z_)/.test(String((error as { code?: string }).code))) throw new ValidationError("Invalid source archive");
    throw error;
  }
}
