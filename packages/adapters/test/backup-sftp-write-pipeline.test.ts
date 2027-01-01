import { incrementalBackupStorage } from "@repo/core";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { Server, utils, type Connection, type SFTPWrapper } from "ssh2";
import { expect, it } from "vitest";
import { uploadIncrementalArtifact, type RecordedBackupArtifact } from "../src/backup/common/incremental";
import "../src/backup/destinations/sftp";
import { resolveDestination } from "../src/backup/registry";
import type { BackupDestination, BackupDestinationRow } from "../src/backup/types";

const { STATUS_CODE } = utils.sftp;

async function withServer(
  configure: (sftp: SFTPWrapper) => void,
  run: (destination: BackupDestination) => Promise<void>,
) {
  const connections = new Set<Connection>();
  const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  });
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    connections.add(client);
    client.on("close", () => connections.delete(client));
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === "test-only") ctx.accept();
      else ctx.reject();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        accept().on("sftp", (acceptSftp) => {
          const sftp = acceptSftp();
          const ok = (id: number) => sftp.status(id, STATUS_CODE.OK);
          sftp.on("MKDIR", ok);
          sftp.on("OPEN", (id) => sftp.handle(id, Buffer.from([1])));
          sftp.on("FSETSTAT", ok);
          sftp.on("CLOSE", ok);
          sftp.on("RENAME", ok);
          configure(sftp);
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const destination = resolveDestination({
      kind: "sftp",
      name: "Loopback backup",
      sshHost: "127.0.0.1",
      sshPort: address.port,
      sshUser: "backup",
      sftpPasswordEnc: "test-only",
      pathPrefix: "/backups",
    } as BackupDestinationRow);
    await run(destination);
  } finally {
    for (const client of connections) client.end();
    await new Promise<void>((resolve) => server.close(resolve));
  }
}

it("pipelines writes from a single large streamed backup buffer", async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i += 4096) payload.writeUInt32BE(i, i);
  const received = Buffer.alloc(payload.length);
  let pending: number | undefined;
  let overlapped = false;
  await withServer(sftp => {
    sftp.on("WRITE", (id, _handle, offset, chunk) => {
      chunk.copy(received, offset);
      // ssh2 writes the first slice separately, then batches the queued writes.
      if (offset > 0 && pending === undefined && !overlapped) {
        pending = id;
        return;
      }
      sftp.status(id, STATUS_CODE.OK);
      if (pending !== undefined) {
        sftp.status(pending, STATUS_CODE.OK);
        pending = undefined;
        overlapped = true;
      }
    });
  }, async destination => {
    await expect(destination.put("snapshot.gz", Readable.from([payload]), {})).resolves.toEqual({
      bytesWritten: payload.length,
    });
    expect(received.equals(payload)).toBe(true);
    expect(overlapped).toBe(true);
  });
});

it("pipelines short, out-of-order verification reads on the same connection as the index", async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i += 4) payload.writeUInt32BE(i, i);
  const stored = gzipSync(payload);
  let remote: Buffer = stored;
  let sessions = 0;
  let reordered = false;
  await withServer(sftp => {
    sessions++;
    let statSeen = false;
    let firstReply: (() => void) | undefined;
    sftp.on("WRITE", id => sftp.status(id, STATUS_CODE.OK));
    sftp.on("STAT", id => {
      statSeen = true;
      sftp.attrs(id, { size: stored.length, mode: 0o100600, uid: 0, gid: 0, atime: 0, mtime: 0 });
    });
    sftp.on("READ", (id, _handle, offset, length) => {
      if (offset >= remote.length) return sftp.status(id, STATUS_CODE.EOF);
      const part = remote.subarray(offset, offset + Math.min(length, 24 * 1024));
      // Hold the first reply until another range arrives on this session.
      if (statSeen && offset === 0) {
        firstReply = () => sftp.data(id, part);
        return;
      }
      sftp.data(id, part);
      if (firstReply) {
        firstReply();
        firstReply = undefined;
        reordered = true;
      }
    });
  }, async destination => {
    const capture = (runId: string, previous: RecordedBackupArtifact[] = []) =>
      uploadIncrementalArtifact(
        destination,
        { projectSlug: "app", serviceName: "data", runId },
        { name: "data.tar", payloadKind: "volume", metadata: {}, stream: Readable.from([payload]) },
        previous,
        [],
      );
    const first = await capture("first");
    const original = incrementalBackupStorage(first)!.chunks[0];
    sessions = 0;
    const next = await capture("same", [first]);
    expect(incrementalBackupStorage(next)!.chunks[0]).toEqual(original);
    expect(sessions).toBe(1);
    expect(reordered).toBe(true);

    // Stat still reports the expected size. Never reuse a damaged block or a valid prefix.
    for (const [run, bytes] of [
      ["short", stored.subarray(0, -1)],
      ["long", Buffer.concat([stored, Buffer.of(1)])],
      ["corrupt", Buffer.alloc(stored.length)],
    ] as const) {
      remote = bytes;
      const repaired = await capture(run, [first]);
      expect(incrementalBackupStorage(repaired)!.chunks[0].key).toContain(`/${run}/blocks/`);
    }
  });
});

/** Answers reads out of order and with less than was asked for. */
function serveReads(
  remote: () => Buffer,
  seen: { waiting: number; most: number; furthest: number },
) {
  return (sftp: SFTPWrapper) => {
    sftp.on("READ", (id, _handle, offset, length) => {
      seen.most = Math.max(seen.most, ++seen.waiting);
      seen.furthest = Math.max(seen.furthest, offset);
      setTimeout(
        () => {
          seen.waiting--;
          try {
            if (offset >= remote().length) sftp.status(id, STATUS_CODE.EOF);
            else sftp.data(id, remote().subarray(offset, offset + Math.min(length, 20 * 1024)));
          } catch {
            // The client hangs up once it has the whole object.
          }
        },
        (offset / RANGE) % 2 ? 2 : 10,
      );
    });
  };
}
const RANGE = 32 * 1024;

it("keeps several reads in flight while a restore downloads, and delivers them in order", async () => {
  const seen = { waiting: 0, most: 0, furthest: 0 };
  let remote: Buffer = Buffer.alloc(0);
  await withServer(
    serveReads(() => remote, seen),
    async (destination) => {
      for (const size of [0, 1, RANGE - 1, RANGE, RANGE + 1, 4 * 1024 * 1024 + 7]) {
        remote = randomBytes(size);
        const chunks: Buffer[] = [];
        for await (const chunk of await destination.get("snapshot.gz")) chunks.push(chunk);
        expect(Buffer.concat(chunks).equals(remote)).toBe(true);
      }
    },
  );
  expect(seen.most).toBeGreaterThan(16);
});

it("stops requesting a restore download that nobody is reading", async () => {
  const seen = { waiting: 0, most: 0, furthest: 0 };
  const remote = Buffer.alloc(16 * 1024 * 1024);
  await withServer(
    serveReads(() => remote, seen),
    async (destination) => {
      const unread = await destination.get("snapshot.gz");
      await expect
        .poll(() => seen.furthest > 0 && seen.waiting === 0, { timeout: 10_000 })
        .toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(seen.furthest).toBeLessThan(4 * 1024 * 1024);
      unread.destroy();
    },
  );
});
