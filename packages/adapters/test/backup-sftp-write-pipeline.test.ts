import { generateKeyPairSync } from "node:crypto";
import { Readable } from "node:stream";
import { Server, utils, type Connection } from "ssh2";
import { expect, it } from "vitest";
import "../src/backup/destinations/sftp";
import { resolveDestination } from "../src/backup/registry";
import type { BackupDestinationRow } from "../src/backup/types";

it("pipelines writes from a single large streamed backup buffer", async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i += 4096) payload.writeUInt32BE(i, i);
  const received = Buffer.alloc(payload.length);
  const connections = new Set<Connection>();
  let inFlight = 0;
  let peakInFlight = 0;
  const { STATUS_CODE } = utils.sftp;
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
          sftp.on("WRITE", (id, _handle, offset, chunk) => {
            chunk.copy(received, offset);
            peakInFlight = Math.max(peakInFlight, ++inFlight);
            setTimeout(() => {
              inFlight--;
              ok(id);
            }, 20);
          });
          sftp.on("CLOSE", ok);
          sftp.on("RENAME", ok);
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const destination = resolveDestination({
      kind: "sftp",
      name: "Loopback backup",
      sshHost: "127.0.0.1",
      sshPort: (server.address() as { port: number }).port,
      sshUser: "backup",
      sftpPasswordEnc: "test-only",
      pathPrefix: "/backups",
    } as BackupDestinationRow);
    await expect(destination.put("snapshot.gz", Readable.from([payload]), {})).resolves.toEqual({
      bytesWritten: payload.length,
    });
    expect(received.equals(payload)).toBe(true);
    expect(peakInFlight).toBeGreaterThan(1);
  } finally {
    for (const client of connections) client.end();
    await new Promise<void>((resolve) => server.close(resolve));
  }
});
