/**
 * SFTP destination — backup storage on any SSH-reachable host.
 *
 * Streaming-native: artifact bytes are piped directly in both
 * directions, without staging them on the API host.
 *
 * Atomic uploads: write to `<path>.uploading`, then sftp.rename to
 * `<path>` after the stream closes. POSIX rename is atomic on the
 * same filesystem.
 *
 * Individual operations open their own connection. Incremental uploads and
 * retention sweeps share one connection across their batches.
 *
 * Used by BOTH `sftp` and `openship_server` destination kinds — the
 * apps/api layer translates `openship_server` rows into SFTP rows
 * (hydrating creds from the user's `servers` table) before
 * resolveDestination sees them.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { Client, type SFTPWrapper } from "ssh2";
import { posix } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { randomBytes } from "node:crypto";
import { resolvePinnedHost } from "../../system/outbound-target";
import { decryptCredential } from "../common/credentials";
import { registerDestination } from "../registry";
import { mapConcurrent, safeErrorMessage } from "@repo/core";
import type {
  BackupDestination,
  BackupDestinationRow,
  BackupUploadSession,
  DestinationCapability,
  HeadInfo,
  ListOpts,
  ListPage,
  PutOpts,
  PutResult,
} from "../types";

const CAPS: ReadonlySet<DestinationCapability> = new Set<DestinationCapability>([
  "streamingPut",
  "streamingGet",
]);

/**
 * Idle ceiling for one artifact upload — silence, not wall clock, for the same
 * reason capture and restore bound on idle: an honest multi-hour artifact must
 * not be strangled, and a wedged one must not be forever.
 *
 * Must never be TIGHTER than the producer's own idle allowance (execStream's
 * 10-minute default). `put`'s body is the dump stream itself, so from here a
 * source that has gone quiet — pg_dump waiting on a lock, a cold-cache table
 * scan, a user's custom command — is indistinguishable from a dead destination.
 * A shorter bound here would silently override that budget and fail healthy
 * backups of large databases.
 */
const TRANSFER_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const UPLOAD_STALL_PROBE_MS = 30 * 1000;

// Keep the queue bounded while allowing `_writev` to send multiple packets at once.
const UPLOAD_BUFFER_BYTES = 8 * 1024 * 1024;
// Stay below ssh2's default write packet limit for non-OpenSSH peers too.
const SFTP_WRITE_CHUNK_BYTES = 31 * 1024;
const SFTP_CONTROL_TIMEOUT_MS = 10_000;
// ssh2's ReadStream waits for each reply. Keep several independent ranges in flight
// without buffering a second block or issuing an unbounded number of requests.
const READ_RANGE_BYTES = 64 * 1024;
const READ_CONCURRENCY = 8;
// The OpenSSH client's own defaults: up to 64 requests of 32 KiB, so 2 MiB in flight.
const DOWNLOAD_RANGE_BYTES = 32 * 1024;
const DOWNLOAD_CONCURRENCY = 64;

async function* sftpWriteChunks(body: Readable): AsyncGenerator<Buffer> {
  for await (const value of body) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    for (let offset = 0; offset < bytes.length; offset += SFTP_WRITE_CHUNK_BYTES) {
      yield bytes.subarray(offset, offset + SFTP_WRITE_CHUNK_BYTES);
    }
  }
}

/** Control requests must also settle when a broken channel drops its callbacks. */
function sftpRequest<T = void>(
  label: string,
  start: (done: (error?: Error | null, value?: T) => void) => void,
  signal?: AbortSignal,
  timeoutMs = SFTP_CONTROL_TIMEOUT_MS,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value as T);
    };
    const onAbort = () => finish(signal?.reason ?? new Error("SFTP connection closed"));
    const timer = setTimeout(
      () => finish(new Error(`SFTP ${label} timed out`)),
      timeoutMs,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) return onAbort();
    try {
      start(finish);
    } catch (error) {
      observeCaughtError(error, "adapters/backup/destinations/sftp");
      finish(error as Error);
    }
  });
}

async function readStoredBlock(
  sftp: SFTPWrapper,
  signal: AbortSignal,
  path: string,
  size: number,
): Promise<Buffer> {
  const handle = await sftpRequest<Buffer>("block open", done => sftp.open(path, "r", done), signal);
  try {
    // The recorded gzip size is bounded by incrementalBackupStorage. Probe one byte
    // past it too: a file that grew since stat must not pass on a valid prefix.
    const bytes = Buffer.allocUnsafe(size + 1);
    const starts = Array.from({ length: Math.ceil(size / READ_RANGE_BYTES) }, (_, i) => i * READ_RANGE_BYTES);
    starts.push(size);
    await mapConcurrent(starts, READ_CONCURRENCY, async start => {
      const end = start === size ? size + 1 : Math.min(start + READ_RANGE_BYTES, size);
      let offset = start;
      while (offset < end) {
        const count = await sftpRequest<number>("block read", done => {
          sftp.read(handle, bytes, offset, end - offset, offset, done);
        }, signal, TRANSFER_IDLE_TIMEOUT_MS);
        if (start === size) {
          if (count) throw new Error("Backup object is larger than its recorded size");
          return;
        }
        if (!count) throw new Error("Backup object is shorter than its recorded size");
        offset += count; // Short non-EOF reads are legal even within a range.
      }
    });
    return bytes.subarray(0, size);
  } finally {
    await sftpRequest("block close", done => sftp.close(handle, done), signal);
  }
}

/**
 * Yield a whole file in order while later ranges are already on their way. The handle is
 * not closed here: each download has its own connection, and ending that releases it.
 */
async function* readObject(
  sftp: SFTPWrapper,
  path: string,
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  const handle = await sftpRequest<Buffer>(
    "object open",
    (done) => sftp.open(path, "r", done),
    signal,
  );
  const readRange = async (start: number) => {
    const bytes = Buffer.allocUnsafe(DOWNLOAD_RANGE_BYTES);
    let length = 0;
    while (length < bytes.length) {
      const count = await sftpRequest<number>(
        "object read",
        (done) => {
          sftp.read(handle, bytes, length, bytes.length - length, start + length, done);
        },
        signal,
        TRANSFER_IDLE_TIMEOUT_MS,
      );
      if (!count) break; // Only a reply without data is EOF. Short reads are legal.
      length += count;
    }
    return bytes.subarray(0, length);
  };
  const inFlight: Array<Promise<Buffer>> = [];
  let next = 0;
  // Open the window as data arrives, so a small object does not request far past its end.
  for (let window = 1; ; window = Math.min(window * 2, DOWNLOAD_CONCURRENCY)) {
    while (inFlight.length < window) {
      const range = readRange(next);
      range.catch(() => {
        /* diagnostics-ignore: Awaiting the range in order reports its failure. */
      });
      inFlight.push(range);
      next += DOWNLOAD_RANGE_BYTES;
    }
    const bytes = await inFlight.shift()!;
    if (bytes.length) yield bytes;
    if (bytes.length < DOWNLOAD_RANGE_BYTES) return;
  }
}

interface ConnectionConfig {
  host: string;
  port: number;
  username: string;
  keepaliveInterval: number;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

interface SftpUploadSession {
  sftp: SFTPWrapper;
  signal: AbortSignal;
  directories: Set<string>;
}

class SftpDestinationImpl implements BackupDestination {
  readonly kind: "sftp" | "openship_server";
  readonly capabilities = CAPS;

  private readonly conn: ConnectionConfig;
  private readonly rootPath: string;
  private readonly publicNetworkOnly: boolean;

  constructor(row: BackupDestinationRow) {
    this.publicNetworkOnly = row.publicNetworkOnly === true;
    this.kind = row.kind === "openship_server" ? "openship_server" : "sftp";

    if (!row.sshHost) {
      throw new Error(`SFTP destination "${row.name}" missing sshHost`);
    }
    if (!row.sshUser) {
      throw new Error(`SFTP destination "${row.name}" missing sshUser`);
    }

    const password = decryptCredential(row.sftpPasswordEnc);
    const privateKey = decryptCredential(row.sftpPrivateKeyEnc);
    const passphrase = decryptCredential(row.sftpKeyPassphraseEnc);

    if (!password && !privateKey) {
      throw new Error(
        `SFTP destination "${row.name}" requires a password or private key`,
      );
    }

    this.conn = {
      host: row.sshHost,
      port: row.sshPort ?? 22,
      username: row.sshUser,
      // Incremental uploads can validate old blocks on separate connections between puts.
      keepaliveInterval: 15_000,
      ...(row.sshHostKey ? { hostVerifier: (key: Buffer) => key.toString("base64") === row.sshHostKey } : {}),
      ...(password ? { password } : {}),
      ...(privateKey ? { privateKey, ...(passphrase ? { passphrase } : {}) } : {}),
    };
    this.rootPath = (row.pathPrefix ?? "/").replace(/\/+$/, "") || "/";
  }

  private fullPath(key: string): string {
    if (key.includes("\0")) {
      throw new Error("Key contains a null byte");
    }
    const cleaned = key.replace(/^\/+/, "");

    // posix.join collapses '.' but NOT '..' that walks above the root —
    // normalize first, then assert the normalized result still sits
    // under rootPath. An attacker-controlled segment like `../../etc`
    // would otherwise let an SFTP destination write outside its
    // configured pathPrefix.
    const root = posix.resolve("/", this.rootPath);
    const candidate = posix.resolve(root, cleaned);
    if (root !== "/" && candidate !== root && !candidate.startsWith(root + "/")) {
      throw new Error(
        `SFTP key escapes destination root (${this.rootPath}): ${key}`,
      );
    }
    return candidate;
  }

  // ── Connection helper ────────────────────────────────────────────────

  private async withSftp<T>(
    fn: (sftp: SFTPWrapper, signal: AbortSignal) => Promise<T>,
    timeoutMs?: number,
    cancelSignal?: AbortSignal,
  ): Promise<T> {
    const client = new Client();
    const abort = new AbortController();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        cancelSignal?.removeEventListener("abort", onCancel);
        try {
          client.end();
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/backup/destinations/sftp");
          // already ended
        }
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        abort.abort(error);
        cleanup();
        reject(error);
      };
      const onCancel = () => fail(cancelSignal?.reason ?? new Error("SFTP operation cancelled"));
      cancelSignal?.addEventListener("abort", onCancel, { once: true });
      if (cancelSignal?.aborted) return onCancel();
      if (timeoutMs) {
        timer = setTimeout(() => fail(new Error("SFTP cleanup timed out")), timeoutMs);
      }
      client
        .on("ready", () => {
          if (settled) return;
          sftpRequest<SFTPWrapper>("channel open", (done) => client.sftp(done), abort.signal)
            .then((sftp) => {
              abort.signal.throwIfAborted();
              return fn(sftp, abort.signal);
            })
            .then(
              (val) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(val);
              },
              fail,
            );
        })
        .on("error", fail)
        .on("close", () => fail(new Error("SFTP connection closed before the operation completed")));
      try {
        if (this.publicNetworkOnly) {
          void resolvePinnedHost(this.conn.host, false, AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]))
            .then(({ ip }) => {
              abort.signal.throwIfAborted();
              client.connect({ ...this.conn, host: ip });
            })
            .catch(fail);
        } else {
          client.connect(this.conn);
        }
      } catch (error) {
        observeCaughtError(error, "adapters/backup/destinations/sftp");
        fail(error);
      }
    });
  }

  // ── Recursive mkdir (SFTP has no mkdir -p) ───────────────────────────

  private async ensureDir(sftp: SFTPWrapper, dir: string, signal: AbortSignal): Promise<void> {
    const parts = dir.split("/").filter(Boolean);
    let current = dir.startsWith("/") ? "" : ".";
    for (const part of parts) {
      current = current === "" ? `/${part}` : posix.join(current, part);
      // eslint-disable-next-line no-await-in-loop
      await sftpRequest("directory creation", (done) => {
        sftp.mkdir(current, (err) => {
          if (signal.aborted) return;
          if (!err) return done();
          // EEXIST / "Failure" / code 4 = already exists. We can't
          // reliably check by code (depends on server), so try stat
          // and treat-as-ok if it's a directory.
          sftp.stat(current, (statErr, stats) => {
            if (statErr) return done(err);
            if (stats.isDirectory()) return done();
            done(new Error(`${current} exists but is not a directory`));
          });
        });
      }, signal);
    }
  }

  /** A missing file is already clean; every deletion uses the same deadline. */
  private async unlinkIfPresent(
    sftp: SFTPWrapper,
    path: string,
    signal: AbortSignal,
    label = "file deletion",
  ): Promise<void> {
    await sftpRequest(label, (done) => {
      sftp.unlink(path, (error) => {
        const missing = (error as { code?: number } | null)?.code === 2;
        done(missing ? null : error);
      });
    }, signal);
  }

  // ── BackupDestination interface ──────────────────────────────────────

  async preflight(): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const probeName = `.openship-probe-${randomBytes(6).toString("hex")}`;
      await this.withSftp(async (sftp, signal) => {
        await this.ensureDir(sftp, this.rootPath, signal);
        const probePath = posix.join(this.rootPath, probeName);
        await sftpRequest("write probe", (done) => {
          // ssh2's autoClose destroys in _final, before Node can emit finish.
          // Close explicitly after finish so a complete write and an interrupted
          // write remain distinguishable on both Node and Bun.
          const ws = sftp.createWriteStream(probePath, { autoClose: false });
          let finishedWriting = false;
          ws.on("finish", () => { finishedWriting = true; ws.destroy(); });
          ws.on("error", done);
          ws.on("close", () => done(
            finishedWriting ? undefined : new Error("SFTP write probe closed before all bytes were written"),
          ));
          ws.end("ok");
        }, signal);
        await this.unlinkIfPresent(sftp, probePath, signal);
      });
      return { ok: true };
    } catch (err) {
      observeCaughtError(err, "adapters/backup/destinations/sftp");
      return {
        ok: false,
        reason: safeErrorMessage(err),
      };
    }
  }

  async withUploadSession<T>(work: (session: BackupUploadSession) => Promise<T>): Promise<T> {
    const release = new AbortController();
    let ready: Promise<SftpUploadSession> | undefined;
    let closed: Promise<void> | undefined;
    const connect = () => ready ??= new Promise<SftpUploadSession>((resolve, reject) => {
      closed = this.withSftp((sftp, signal) => {
        resolve({ sftp, signal, directories: new Set() });
        return new Promise<void>((done) => {
          release.signal.addEventListener("abort", () => done(), { once: true });
        });
      }, undefined, release.signal).catch(reject);
    });
    try {
      return await work({
        put: async (key, body) => {
          const session = await connect().catch(error => {
            body.destroy();
            throw error;
          });
          return this.putObject(key, body, session);
        },
        head: async key => {
          const { sftp, signal } = await connect();
          return this.statObject(sftp, signal, this.fullPath(key));
        },
        readBlock: async (key, size) => {
          const { sftp, signal } = await connect();
          return readStoredBlock(sftp, signal, this.fullPath(key), size);
        },
      });
    } finally {
      release.abort();
      await closed;
    }
  }

  put(key: string, body: Readable, _opts: PutOpts): Promise<PutResult> {
    return this.putObject(key, body);
  }

  private async putObject(key: string, body: Readable, session?: SftpUploadSession): Promise<PutResult> {
    const target = this.fullPath(key);
    const tmp = `${target}.uploading-${randomBytes(4).toString("hex")}`;
    let bytesWritten = 0;
    let uploadStarted = false;

    const upload = async (sftp: SFTPWrapper, signal: AbortSignal) => {
      const directory = posix.dirname(target);
      if (!session?.directories.has(directory)) {
        await this.ensureDir(sftp, directory, signal);
        session?.directories.add(directory);
      }
      signal.throwIfAborted();

      await new Promise<void>((resolve, reject) => {
        // ssh2 waits for each packet's reply within a single write. Slicing large
        // buffers lets the write stream batch separate writes with `_writev`.
        uploadStarted = true;
        const ws = sftp.createWriteStream(tmp, { highWaterMark: UPLOAD_BUFFER_BYTES, autoClose: false });
        const chunks = Readable.from(sftpWriteChunks(body), { objectMode: false });
        let lastProgressAt = Date.now();
        let settled = false;
        let finishedWriting = false;

        let watchdog: ReturnType<typeof setInterval> | undefined;

        const onSettled: Array<() => void> = [];
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          if (watchdog) clearInterval(watchdog);
          for (const stop of onSettled) stop();
          // One last read, so a fast upload that finished inside a single tracker
          // interval still reports the bytes it actually stored.
          const acked = (ws as unknown as { bytesWritten?: number }).bytesWritten ?? 0;
          if (acked > bytesWritten) bytesWritten = acked;
          if (err) {
            ws.destroy();
            body.destroy();
            chunks.destroy();
            reject(err);
          } else {
            resolve();
          }
        };

        // A wedged upload used to hang the run — and the worker slot behind it —
        // with no error and no close, leaving a `.uploading-*` temp file frozen at
        // a fixed size (#516). This bound is deliberately cause-agnostic: it says
        // nothing about WHY the bytes stopped, only that they did.
        watchdog = setInterval(() => {
          if (settled || Date.now() - lastProgressAt <= TRANSFER_IDLE_TIMEOUT_MS) return;
          finish(
            new Error(
              `SFTP upload stalled: no write progress for ${TRANSFER_IDLE_TIMEOUT_MS / 1000}s ` +
                `(wrote ${bytesWritten} bytes so far). Retry; if it recurs, check both ends — ` +
                `whether the source is still producing bytes, and the destination's SFTP subsystem.`,
            ),
          );
        }, UPLOAD_STALL_PROBE_MS);
        (watchdog as { unref?: () => void }).unref?.();

        ws.on("error", (err: Error) => { observeCaughtError(err, "adapters/backup/destinations/sftp"); return finish(err); });
        ws.on("finish", () => { finishedWriting = true; ws.destroy(); });
        ws.on("close", () => finish(finishedWriting ? undefined : new Error("SFTP upload closed before all bytes were written")));
        const onAbort = () => finish(signal.reason ?? new Error("SFTP connection closed"));
        signal.addEventListener("abort", onAbort, { once: true });
        onSettled.push(() => signal.removeEventListener("abort", onAbort));
        // Progress is measured at the WRITE side (`ws`), not by counting bytes read
        // out of `body`. Those are different questions: with a fast producer and a
        // dead destination, bytes leave `body` into the write buffer and the stall
        // watchdog sees healthy "progress" for as long as that buffer keeps
        // accepting. `ws.bytesWritten` only advances when the server has
        // acknowledged a write, which is the only evidence the upload is moving.
        // It is also the number this function returns, so a reported byte count now
        // means "stored", not "handed over".
        const trackProgress = setInterval(() => {
          const acked = (ws as unknown as { bytesWritten?: number }).bytesWritten ?? 0;
          if (acked <= bytesWritten) return;
          bytesWritten = acked;
          lastProgressAt = Date.now();
        }, 1000);
        (trackProgress as { unref?: () => void }).unref?.();
        onSettled.push(() => clearInterval(trackProgress));
        chunks.on("error", (err) => {
          observeCaughtError(err, "adapters/backup/destinations/sftp");
          finish(err);
        });
        if (signal.aborted) return onAbort();
        chunks.pipe(ws);
      });

      // Atomic finalize.
      await sftpRequest("upload finalization", (done) => {
        sftp.rename(tmp, target, (err) => {
          if (!err) return done();
          // POSIX rename refuses to overwrite on some servers. Try
          // unlink + rename as the fallback.
          sftp.unlink(target, () => {
            sftp.rename(tmp, target, done);
          });
        });
      }, signal);
    };
    try {
      if (session) await upload(session.sftp, session.signal);
      else await this.withSftp(upload);
    } catch (error) {
      body.destroy();
      if (!uploadStarted) throw error;
      // The upload connection may already be dead. Reconnect with a deadline;
      // a failed cleanup must neither mask the upload error nor hold the worker.
      await this.withSftp(
        (sftp, signal) => this.unlinkIfPresent(sftp, tmp, signal, "temporary upload cleanup"),
        SFTP_CONTROL_TIMEOUT_MS,
      ).catch((cleanupError) => {
        errorDiagnostics.warn("adapters/backup/destinations/sftp", `[sftp] Could not reclaim temporary upload ${tmp}: ${safeErrorMessage(cleanupError)}`, cleanupError);
      });
      throw error;
    }

    return { bytesWritten };
  }

  async get(key: string): Promise<Readable> {
    const target = this.fullPath(key);
    const out = new PassThrough();
    out.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/backup/destinations/sftp"); });
    const cancelled = new AbortController();
    out.once("close", () => {
      if (!out.readableEnded) cancelled.abort(new Error("SFTP download consumer closed early"));
    });
    // Keep the shared connection lifecycle until every remote byte is handed
    // off. A dropped SSH channel must fail the reader, not leave restore waiting
    // forever for an EOF that the disconnected server can no longer send.
    void this.withSftp(async (sftp, signal) => {
      const reads = new AbortController();
      const source = Readable.from(readObject(sftp, target, reads.signal), { objectMode: false });
      const stop = (error: Error) => {
        reads.abort(error); // A reply that never comes would otherwise hold up destroy().
        source.destroy(error);
      };
      const onAbort = () => stop(signal.reason as Error);
      signal.addEventListener("abort", onAbort, { once: true });
      let idle: ReturnType<typeof setTimeout> | undefined;
      const touch = () => {
        clearTimeout(idle);
        idle = setTimeout(() => stop(new Error("SFTP download stalled: no read progress for 600s")), TRANSFER_IDLE_TIMEOUT_MS);
        idle.unref?.();
      };
      source.on("data", touch);
      out.on("drain", touch);
      touch();
      try {
        await pipeline(source, out);
      } finally {
        clearTimeout(idle);
        reads.abort(); // Settles the ranges requested past the end.
        source.off("data", touch);
        out.off("drain", touch);
        signal.removeEventListener("abort", onAbort);
      }
    }, undefined, cancelled.signal).catch(error => { observeCaughtError(error, "adapters/backup/destinations/sftp"); return out.destroy(error as Error); });
    return out;
  }

  async head(key: string): Promise<HeadInfo | null> {
    const target = this.fullPath(key);
    return this.withSftp((sftp, signal) => this.statObject(sftp, signal, target));
  }

  private statObject(sftp: SFTPWrapper, signal: AbortSignal, target: string) {
    return sftpRequest<HeadInfo | null>("file stat", (done) => {
      sftp.stat(target, (err, stats) => {
        if (err) {
          if ("code" in err && err.code === 2) return done(null, null); // SFTP_STATUS_NO_SUCH_FILE
          return done(err);
        }
        done(null, { sizeBytes: stats.size, uploadedAt: new Date(stats.mtime * 1000) });
      });
    }, signal);
  }

  async list(prefix: string, opts?: ListOpts): Promise<ListPage> {
    const root = this.fullPath(prefix);
    const limit = opts?.limit ?? 1000;
    const entries: ListPage["entries"] = [];

    await this.withSftp(async (sftp, signal) => {
      const walk = async (dir: string, relBase: string): Promise<void> => {
        const dirents = await sftpRequest<
          Array<{ filename: string; longname: string; attrs: { isDirectory(): boolean; isFile(): boolean; size: number; mtime: number } }>
        >("directory listing", (done) => {
          sftp.readdir(dir, (err, list) => {
            if (err) {
              const code = (err as { code?: number }).code;
              if (code === 2) return done(null, []); // missing dir = empty
              return done(err);
            }
            done(null, list);
          });
        }, signal);

        for (const dirent of dirents) {
          if (entries.length >= limit) return;
          const childRel = posix.join(relBase, dirent.filename);
          const childAbs = posix.join(dir, dirent.filename);
          if (dirent.attrs.isDirectory()) {
            await walk(childAbs, childRel);
          } else if (dirent.attrs.isFile()) {
            entries.push({
              key: posix.join(prefix, childRel),
              size: dirent.attrs.size,
              uploadedAt: new Date(dirent.attrs.mtime * 1000),
            });
          }
        }
      };
      await walk(root, "");
    });

    return { entries };
  }

  async delete(key: string): Promise<void> {
    const target = this.fullPath(key);
    await this.withSftp(
      (sftp, signal) => this.unlinkIfPresent(sftp, target, signal),
    );
  }

  async deleteMany(keys: string[]): Promise<{
    deleted: string[];
    failed: Array<{ key: string; error: string }>;
  }> {
    if (keys.length === 0) return { deleted: [], failed: [] };
    const deleted: string[] = [];
    const failed: Array<{ key: string; error: string }> = [];

    await this.withSftp(async (sftp, signal) => {
      for (const key of keys) {
        // eslint-disable-next-line no-await-in-loop
        try {
          await this.unlinkIfPresent(sftp, this.fullPath(key), signal);
          deleted.push(key);
        } catch (error) {
          observeCaughtError(error, "adapters/backup/destinations/sftp");
          failed.push({ key, error: safeErrorMessage(error) });
        }
      }
    });

    return { deleted, failed };
  }
}

// Both `sftp` and `openship_server` resolve to the SAME implementation —
// the apps/api layer hydrates openship_server rows with the user's
// `servers` table credentials before reaching this point, so the
// adapter sees a normal SFTP row in both cases.
registerDestination("sftp", (row) => new SftpDestinationImpl(row));
registerDestination("openship_server", (row) => new SftpDestinationImpl(row));
