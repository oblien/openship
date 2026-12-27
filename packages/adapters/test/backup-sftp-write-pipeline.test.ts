import { incrementalBackupStorage } from "@repo/core";
import { generateKeyPairSync } from "node:crypto";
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
