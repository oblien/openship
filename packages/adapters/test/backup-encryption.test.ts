import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_CHUNK_BYTES, incrementalBackupStorage } from "@repo/core";
import {
  artifactKey,
  openBackupArtifact,
  resolveDestination,
  uploadIncrementalArtifact,
  type BackupDestination,
  type BackupDestinationRow,
  type PutOpts,
  type RecordedBackupArtifact,
} from "../src/backup";
import { withEncryption } from "../src/backup/common/encryption";

const SECRET = "a-test-instance-secret-with-32-characters";
let root: string;
beforeEach(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
  root = await mkdtemp(join(tmpdir(), "openship-encryption-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const parts = { projectSlug: "app", serviceName: "data", runId: "run-1", encrypted: true };
const store = () =>
  resolveDestination({
    id: "test",
    organizationId: "test",
    name: "Test",
    kind: "local",
    endpoint: root,
  } as BackupDestinationRow);
const secretText = "private meeting notes ".repeat(5000);

describe("encrypted backups", () => {
  it("stores ciphertext that the documented openssl recovery opens", async () => {
    const key = artifactKey(parts, "data.tar");
    const destination = store();
    const body = Buffer.from(secretText);
    const written = await destination.put(
      key,
      Readable.from([body.subarray(0, 7), body.subarray(7)]),
      {
        size: body.length,
        sha256: createHash("sha256").update(body).digest("hex"),
      },
    );
    expect(written.bytesWritten).toBe(body.length);
    expect((await destination.head(key))?.sizeBytes).toBe(body.length);
    expect(await buffer(await destination.get(key))).toEqual(body);

    const file = join(root, key);
    expect((await readFile(file)).includes("private meeting")).toBe(false);
    const docs = await readFile(join(__dirname, "../../../docs/backups.md"), "utf8");
    const recipe = docs.match(/```sh\n(key=\$\(node[\s\S]*?)```/)![1];
    execFileSync("sh", ["-euc", recipe], {
      env: { ...process.env, file, BETTER_AUTH_SECRET: SECRET },
    });
    expect(await readFile(file.replace(/\.openship-enc$/, ""))).toEqual(body);
  });

  it("never reuses readable blocks after encryption is turned on", async () => {
    const destination = store();
    const body = Buffer.concat([randomBytes(BACKUP_CHUNK_BYTES), Buffer.from(secretText)]);
    const capture = (runId: string, encrypted: boolean, previous: RecordedBackupArtifact[]) =>
      uploadIncrementalArtifact(
        destination,
        { ...parts, runId, encrypted },
        { name: "data.tar", stream: Readable.from([body]), metadata: {}, payloadKind: "volume" },
        previous,
        [],
      );
    const plain = await capture("run-1", false, []);
    const first = await capture("run-2", true, [plain]);
    const second = await capture("run-3", true, [first]);
    const keys = (run: RecordedBackupArtifact) =>
      incrementalBackupStorage(run)!.chunks.map((chunk) => chunk.key);
    expect(
      keys(first).every((key) => key.includes("/run-2/") && key.endsWith(".openship-enc")),
    ).toBe(true);
    expect(keys(second)).toEqual(keys(first));
    const digests = incrementalBackupStorage(first)!.chunks.map((chunk) => chunk.contentSha256);
    expect(digests.some((digest) => keys(first).join().includes(digest))).toBe(false);
    for (const run of [plain, first, second])
      expect((await buffer(await openBackupArtifact(destination, run))).equals(body)).toBe(true);
  });

  it("refuses to open a backup made with another secret, or a damaged header", async () => {
    const destination = store();
    const key = artifactKey(parts, "data.tar");
    await destination.put(key, Readable.from([secretText]), {});
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET.toUpperCase());
    await expect(destination.get(key)).rejects.toThrow("different BETTER_AUTH_SECRET");
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    await truncate(join(root, key), 10);
    await expect(destination.get(key)).rejects.toThrow("truncated");
  });

  it("keeps readable metadata away from the storage", async () => {
    const put = vi.fn(async (_key: string, body: Readable, _opts: PutOpts) => ({
      bytesWritten: (await buffer(body)).length,
    }));
    const destination = withEncryption({ put } as unknown as BackupDestination);
    await destination.put(artifactKey(parts, "data.tar"), Readable.from([secretText]), {
      contentType: "application/octet-stream",
      metadata: { path: "/srv/customers" },
    });
    expect(put.mock.calls[0]![2]).toEqual({ contentType: "application/octet-stream" });
  });

  it("fails the upload when the source breaks before storage starts reading", async () => {
    const destination = store();
    const source = new PassThrough();
    const pending = destination.put(artifactKey(parts, "data.tar"), source, {});
    source.destroy(new Error("capture stopped"));
    await expect(pending).rejects.toThrow("capture stopped");
    expect(await destination.head(artifactKey(parts, "data.tar"))).toBeNull();
  });
});
