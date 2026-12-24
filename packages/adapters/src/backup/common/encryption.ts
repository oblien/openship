import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  type Decipher,
} from "node:crypto";
import { PassThrough, pipeline, Transform, type Readable } from "node:stream";
import { backupEncryptionKey } from "./credentials";
import type { BackupDestination, HeadInfo } from "../types";

export const BACKUP_ENCRYPTION = "aes-256-ctr";
/** Marks an encrypted object. Keys are recorded per object, so runs captured before and
 *  after a policy change, and incremental blocks shared between them, restore correctly. */
export const ENCRYPTED_SUFFIX = ".openship-enc";
const IV_BYTES = 16;
const NONCE_BYTES = 12;

type Put = BackupDestination["put"];
const isEncrypted = (key: string) => key.endsWith(ENCRYPTED_SUFFIX);
/** The IV ends in a tag over its random part, so a wrong key is refused instead of
 *  decrypting to noise of the right size. */
const ivFor = (nonce: Buffer, key: Buffer) =>
  Buffer.concat([nonce, createHmac("sha256", key).update(nonce).digest()], IV_BYTES);

function decipherFor(stored: Buffer): Decipher {
  const key = backupEncryptionKey();
  const iv = stored.subarray(0, IV_BYTES);
  if (!ivFor(iv.subarray(0, NONCE_BYTES), key).equals(iv))
    throw new Error("Backup is damaged or was encrypted with a different BETTER_AUTH_SECRET");
  return createDecipheriv(BACKUP_ENCRYPTION, key, iv);
}

function encrypt(body: Readable): Readable {
  const key = backupEncryptionKey();
  const iv = ivFor(randomBytes(NONCE_BYTES), key);
  const stored = new PassThrough();
  stored.write(iv);
  // `pipeline` hands failures to the stream its consumer reads, and closes both ends.
  return pipeline(body, createCipheriv(BACKUP_ENCRYPTION, key, iv), stored, () => {});
}

/** Resolves once the key is known to fit, which is before a restore clears its target. */
function decrypt(stored: Readable): Promise<Readable> {
  return new Promise((resolve, reject) => {
    let head = Buffer.alloc(0);
    let decipher: Decipher | undefined;
    const plain = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (decipher) return done(null, decipher.update(chunk));
        head = Buffer.concat([head, chunk]);
        if (head.length < IV_BYTES) return done();
        try {
          decipher = decipherFor(head);
        } catch (error) {
          // diagnostics-ignore: rejected through the pipeline callback below
          return done(error as Error);
        }
        resolve(plain);
        done(null, decipher.update(head.subarray(IV_BYTES)));
      },
      flush: (done) => done(decipher ? null : new Error("Encrypted backup is truncated")),
    });
    pipeline(stored, plain, (error) => error && reject(error));
  });
}

const encryptedPut =
  (put: Put): Put =>
  async (key, body, opts) => {
    if (!isEncrypted(key)) return put(key, body, opts);
    // Everything else describes the plaintext: its digest and ETag no longer match the
    // stored bytes, and metadata such as source paths would be stored readable.
    const { size, contentType } = opts;
    const { bytesWritten } = await put(key, encrypt(body), {
      contentType,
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
 * CTR does not authenticate content. As for unencrypted backups, that is the job of the
 * SHA-256 that OpenShip records outside the destination and checks on restore.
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
