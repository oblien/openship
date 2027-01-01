import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { formatPrivateKeyForOpenSsh, transferSourceArchive } from "./remote-transfer";

describe("formatPrivateKeyForOpenSsh", () => {
  const key = [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "b3BlbnNzaC1rZXktdjEAAAAA",
    "-----END OPENSSH PRIVATE KEY-----",
  ].join("\n");

  it("restores the final LF OpenSSH requires when a stored key lacks one", () => {
    expect(formatPrivateKeyForOpenSsh(key)).toBe(`${key}\n`);
  });

  it("normalizes pasted Windows line endings without adding another final LF", () => {
    expect(formatPrivateKeyForOpenSsh(`\uFEFF${key.replace(/\n/g, "\r\n")}\r\n`)).toBe(`${key}\n`);
  });
});

describe("source archive transfer", () => {
  it.each(["complete", "truncated", "failed"] as const)("cleans up a %s fallback upload", async result => {
    const source = await mkdtemp(join(tmpdir(), "source-transfer-"));
    try {
      await writeFile(join(source, "example.txt"), "contents");
      let archive = "";
      let received = 0;
      const commands: string[] = [];
      const upload = transferSourceArchive(source, "/srv/project", {
        config: { host: "server.example" },
        hasRemoteCommand: async () => false,
        async exec(command) {
          commands.push(command);
          return command.startsWith("wc -c") ? String(received) : "";
        },
        async fallback(local, remote, bytes) {
          archive = local;
          expect(remote).toBe("/srv/project.openship-xfer.tar.gz");
          expect((await stat(local)).size).toBe(bytes);
          expect(bytes).toBeGreaterThan(0);
          if (result === "failed") throw new Error("upload failed");
          received = result === "truncated" ? bytes - 1 : bytes;
        },
      });
      if (result === "complete") await upload;
      else await expect(upload).rejects.toThrow(result === "truncated" ? "upload truncated" : "upload failed");
      expect(commands.some(command => command.includes("tar xzf"))).toBe(result === "complete");
      expect(archive).not.toBe("");
      expect(existsSync(archive)).toBe(false);
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });
});
