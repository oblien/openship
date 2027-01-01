import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Server, utils, type Connection } from "ssh2";
import { expect, it } from "vitest";
import { SshExecutor } from "../src/system/ssh-executor";

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

/** A server without rsync, so `transferIn` takes the SFTP path on every platform. */
async function upload(
  source: Buffer,
  refuse: (offset: number, attempt: number) => boolean = () => false,
) {
  let remote: Buffer = Buffer.alloc(0);
  let received: Buffer = Buffer.alloc(0);
  let attempt = 0;
  let waiting = 0;
  let mostWaiting = 0;
  const starts: number[] = [];
  const connections = new Set<Connection>();
  const hostKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  });
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    connections.add(client);
    client.on("error", () => {});
    client.on("authentication", (ctx) =>
      ctx.method === "password" && ctx.password === "test-only" ? ctx.accept() : ctx.reject(),
    );
    client.on("session", (accept) => {
      const session = accept();
      session.on("exec", (acceptExec, _reject, { command }) => {
        const channel = acceptExec();
        if (command.includes("wc -c")) channel.write(String(remote.length));
        if (command.includes("tar xzf")) received = remote;
        channel.exit(command.includes("command -v rsync") ? 1 : 0);
        channel.end();
      });
      session.on("sftp", (acceptSftp) => {
        const sftp = acceptSftp();
        const attrs = () => ({
          size: remote.length,
          mode: 0o100600,
          uid: 0,
          gid: 0,
          atime: 0,
          mtime: 0,
        });
        sftp.on("STAT", (id) =>
          attempt ? sftp.attrs(id, attrs()) : sftp.status(id, STATUS_CODE.NO_SUCH_FILE),
        );
        sftp.on("FSTAT", (id) => sftp.attrs(id, attrs()));
        sftp.on("FSETSTAT", (id) => sftp.status(id, STATUS_CODE.OK));
        sftp.on("CLOSE", (id) => sftp.status(id, STATUS_CODE.OK));
        sftp.on("OPEN", (id, _path, flags) => {
          if (flags & OPEN_MODE.TRUNC) remote = Buffer.alloc(0);
          starts[attempt++] = -1;
          sftp.handle(id, Buffer.from([attempt]));
        });
        sftp.on("WRITE", (id, _handle, offset, chunk) => {
          if (starts[attempt - 1] === -1) starts[attempt - 1] = offset;
          mostWaiting = Math.max(mostWaiting, ++waiting);
          const refused = refuse(offset, attempt);
          if (!refused) {
            const end = Math.max(remote.length, offset + chunk.length);
            remote = Buffer.concat([remote, Buffer.alloc(end - remote.length)]);
            chunk.copy(remote, offset);
          }
          setTimeout(() => {
            waiting--;
            sftp.status(id, refused ? STATUS_CODE.FAILURE : STATUS_CODE.OK);
          }, 20);
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const directory = await mkdtemp(join(tmpdir(), "openship-sftp-upload-"));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const executor = new SshExecutor({
    host: "127.0.0.1",
    port: address.port,
    username: "deploy",
    password: "test-only",
  });
  try {
    await writeFile(join(directory, "source.bin"), source);
    await executor.transferIn(directory, "/srv/app");
    return { received, starts, mostWaiting };
  } finally {
    await executor.dispose();
    for (const client of connections) client.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}

it("does not wait for each reply before sending the next part of an archive", async () => {
  const source = randomBytes(4 * 1024 * 1024);
  const { received, mostWaiting } = await upload(source);
  expect(gunzipSync(received).includes(source)).toBe(true);
  expect(mostWaiting).toBeGreaterThan(16);
});

it("fills the gap a refused write leaves below later writes when it resumes", async () => {
  const source = randomBytes(6 * 1024 * 1024);
  let refused = 0;
  const { received, starts } = await upload(
    source,
    (offset) => offset >= 3 * 1024 * 1024 && refused === 0 && ++refused === 1,
  );
  expect(refused).toBe(1);
  expect(starts).toHaveLength(2);
  // Resumed, not restarted.
  expect(starts[1]).toBeGreaterThan(0);
  expect(gunzipSync(received).includes(source)).toBe(true);
});
