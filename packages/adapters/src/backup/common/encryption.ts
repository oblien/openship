import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { PassThrough, pipeline, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { backupEncryptionKey } from "./credentials";
import type { BackupDestination, HeadInfo } from "../types";

export const BACKUP_ENCRYPTION = "aes-256-gcm";
export const ENCRYPTED_SUFFIX = ".openship-enc";
const isEncrypted = (key: string) => key.endsWith(ENCRYPTED_SUFFIX);

// Tink AES256_GCM_HKDF_1MB, RAW prefix. Each segment is authenticated before
// releasing plaintext. The last-segment bit authenticates the end of the stream.
// https://developers.google.com/tink/streaming-aead/aes_gcm_hkdf_streaming
const SEGMENT = 1024 * 1024;
const TAG = 16;
const SALT = 32;
const HEADER = 1 + SALT + 7;
const storedSize = (size: number) =>
  size + HEADER + TAG * Math.ceil((size + HEADER) / (SEGMENT - TAG));
function plaintextSize(size: number) {
  const result = size - HEADER - TAG * Math.ceil(size / SEGMENT);
  return Number.isSafeInteger(result) && result >= 0 && storedSize(result) === size ? result : null;
}

function segmentCodec(header: Buffer, organizationId: string, key: string) {
  if (header[0] !== HEADER) throw new Error("Invalid encrypted backup header");
  const context = Buffer.from(JSON.stringify([organizationId, key]));
  const derived = Buffer.from(
    hkdfSync("sha256", backupEncryptionKey(), header.subarray(1, 1 + SALT), context, 32),
  );
  const nonce = Buffer.alloc(12);
  header.copy(nonce, 0, 1 + SALT, HEADER);
  let index = 0;

  return (data: Buffer, last: boolean, encrypt: boolean) => {
    // writeUInt32BE rejects overflow rather than reusing a nonce.
    nonce.writeUInt32BE(index++, 7);
    nonce[11] = last ? 1 : 0;
    if (encrypt) {
      const cipher = createCipheriv(BACKUP_ENCRYPTION, derived, nonce);
      return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    }
    if (data.length < TAG || (index > 1 && data.length === TAG))
      throw new Error("Encrypted backup is truncated");
    const cipher = createDecipheriv(BACKUP_ENCRYPTION, derived, nonce);
    cipher.setAuthTag(data.subarray(-TAG));
    try {
      return Buffer.concat([cipher.update(data.subarray(0, -TAG)), cipher.final()]);
    } catch (cause) {
      throw new Error(
        "Backup is damaged or was encrypted with a different BETTER_AUTH_SECRET or object identity",
        { cause },
      );
    }
  };
}

// Keep a single segment and wait for the next byte to decide whether it is final.
// Handle arbitrary transport boundaries, including a split header and an empty file.
async function* segments(
  source: AsyncIterable<Buffer>,
  organizationId: string,
  key: string,
  encrypt: boolean,
) {
  const frame = Buffer.allocUnsafe(encrypt ? SEGMENT - TAG : SEGMENT);
  let used = 0;
  if (encrypt) {
    frame[0] = HEADER;
    randomBytes(HEADER - 1).copy(frame, 1);
    used = HEADER;
  }
  let codec: ReturnType<typeof segmentCodec> | undefined;
  function finish(last: boolean) {
    const first = !codec;
    if (first && used < HEADER) throw new Error("Encrypted backup is truncated");
    const header = frame.subarray(0, HEADER);
    codec ??= segmentCodec(header, organizationId, key);
    const output = codec(frame.subarray(first ? HEADER : 0, used), last, encrypt);
    return first && encrypt ? Buffer.concat([header, output]) : output;
  }
  for await (const value of source) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    for (let offset = 0; offset < chunk.length;) {
      if (used === frame.length) {
        yield finish(false);
        used = 0;
      }
      const bytes = chunk.copy(frame, used, offset);
      used += bytes;
      offset += bytes;
    }
  }
  yield finish(true);
}

/** A wrong key must fail before the caller begins replacing the restore target. */
export function openEncryptedBackup(
  stored: Readable,
  organizationId: string,
  key: string,
): Promise<Readable> {
  return new Promise((resolve, reject) => {
    const plain = new PassThrough();
    pipeline(
      stored,
      async function* (source) {
        for await (const chunk of segments(source, organizationId, key, false)) {
          resolve(plain);
          yield chunk;
        }
      },
      plain,
      (error) => {
        if (error) reject(error);
      },
    );
  });
}

/** Record plaintext byte counts. Keep plaintext metadata and hashes off the destination. */
function encryptedPut(
  put: BackupDestination["put"],
  organizationId: string,
): BackupDestination["put"] {
  return async (key, body, opts) => {
    if (!isEncrypted(key)) return put(key, body, opts);
    const stored = pipeline(
      body,
      (source) => segments(source, organizationId, key, true),
      new PassThrough(),
      () => {},
    );
    try {
      const { bytesWritten } = await put(key, stored, {
        contentType: opts.contentType,
        size: opts.size === undefined ? undefined : storedSize(opts.size),
      });
      const size = plaintextSize(bytesWritten);
      if (size === null) throw new Error("Encrypted backup is truncated");
      return { bytesWritten: size };
    } finally {
      stored.destroy();
    }
  };
}

function plainHead(key: string, head: HeadInfo | null) {
  if (!head || !isEncrypted(key)) return head;
  const sizeBytes = plaintextSize(head.sizeBytes);
  // A malformed previous block must never prevent a fresh capture.
  return sizeBytes === null ? null : { ...head, sizeBytes };
}

/** Select the format from the recorded object key so policy changes leave old restores usable. */
export function withEncryption(
  inner: BackupDestination,
  organizationId: string,
): BackupDestination {
  const outer: BackupDestination = Object.create(inner);
  return Object.assign(outer, {
    put: encryptedPut(inner.put.bind(inner), organizationId),
    get: async (key, options) => {
      if (!isEncrypted(key)) return inner.get(key, options);
      if (options?.range) throw new Error("Encrypted backups do not support ranged reads");
      return openEncryptedBackup(await inner.get(key), organizationId, key);
    },
    head: async (key) => plainHead(key, await inner.head(key)),
    withUploadSession:
      inner.withUploadSession &&
      ((work) =>
        inner.withUploadSession!((session) =>
          work({
            put: encryptedPut(session.put, organizationId),
            head: async (key) => plainHead(key, await session.head(key)),
            readBlock: async (key, size) => {
              if (!isEncrypted(key)) return session.readBlock(key, size);
              const stored = await session.readBlock(key, storedSize(size));
              return buffer(
                await openEncryptedBackup(Readable.from([stored]), organizationId, key),
              );
            },
          }),
        )),
  } satisfies Partial<BackupDestination>);
}
