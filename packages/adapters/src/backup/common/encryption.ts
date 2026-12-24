import { createCipheriv, createDecipheriv, randomBytes, type Decipher } from "node:crypto";
import { PassThrough, pipeline, Transform, type Readable } from "node:stream";
import { backupEncryptionKey } from "./credentials";
import type { BackupDestination, HeadInfo } from "../types";

export const BACKUP_ENCRYPTION = "aes-256-ctr";
/** Marks an encrypted object. Keys are recorded per object, so runs captured before and
 *  after a policy change, and incremental blocks shared between them, restore correctly. */
export const ENCRYPTED_SUFFIX = ".openship-enc";
const IV_BYTES = 16;

type Put = BackupDestination["put"];
const isEncrypted = (key: string) => key.endsWith(ENCRYPTED_SUFFIX);
const decipherFor = (stored: Buffer) =>
  createDecipheriv(BACKUP_ENCRYPTION, backupEncryptionKey(), stored.subarray(0, IV_BYTES));
/** `pipeline` hands failures to the stream its consumer reads, and closes both ends. */
const handled = () => {};

function encrypt(body: Readable): Readable {
  const iv = randomBytes(IV_BYTES);
  const stored = new PassThrough();
  stored.write(iv);
  return pipeline(
    body,
    createCipheriv(BACKUP_ENCRYPTION, backupEncryptionKey(), iv),
    stored,
    handled,
  );
}

function decrypt(stored: Readable): Readable {
  let head = Buffer.alloc(0);
  let decipher: Decipher | undefined;
  const plain = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (decipher) return done(null, decipher.update(chunk));
      head = Buffer.concat([head, chunk]);
      if (head.length < IV_BYTES) return done();
      decipher = decipherFor(head);
      done(null, decipher.update(head.subarray(IV_BYTES)));
    },
  });
  return pipeline(stored, plain, handled);
}

const encryptedPut =
  (put: Put): Put =>
  async (key, body, opts) => {
    if (!isEncrypted(key)) return put(key, body, opts);
    // The caller's digest and the destination's ETag describe different bytes from here on.
    const { sha256: _plaintext, size, ...rest } = opts;
    const { bytesWritten } = await put(key, encrypt(body), {
      ...rest,
      size: size === undefined ? undefined : size + IV_BYTES,
    });
    return { bytesWritten: bytesWritten - IV_BYTES };
  };

const plainHead = (key: string, head: HeadInfo | null) =>
  head && isEncrypted(key) ? { ...head, sizeBytes: head.sizeBytes - IV_BYTES } : head;

/**
 * Encrypt and decrypt marked objects at the storage boundary, so producers, incremental
 * blocks, restore checks and retention keep working with plaintext bytes and sizes.
 *
 * CTR carries no tag of its own. Integrity comes from the SHA-256 that OpenShip records
 * outside the destination and verifies before a restore changes its target.
 */
export function withEncryption(inner: BackupDestination): BackupDestination {
  const outer: BackupDestination = Object.create(inner);
  return Object.assign(outer, {
    put: encryptedPut(inner.put.bind(inner)),
    get: async (key, options) => {
      if (!isEncrypted(key)) return inner.get(key, options);
      if (options?.range) throw new Error("Encrypted backups do not support ranged reads");
      return decrypt(await inner.get(key));
    },
    head: async (key) => plainHead(key, await inner.head(key)),
    withUploadSession:
      inner.withUploadSession &&
      ((work) =>
        inner.withUploadSession!((session) =>
          work({
            put: encryptedPut(session.put),
            head: async (key) => plainHead(key, await session.head(key)),
            readBlock: async (key, size) => {
              if (!isEncrypted(key)) return session.readBlock(key, size);
              const stored = await session.readBlock(key, size + IV_BYTES);
              return decipherFor(stored).update(stored.subarray(IV_BYTES));
            },
          }),
        )),
  } satisfies Partial<BackupDestination>);
}
