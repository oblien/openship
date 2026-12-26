import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_CHUNK_BYTES, backupArtifactObjects, incrementalBackupStorage } from "@repo/core";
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
const store = (organizationId = "test") =>
  resolveDestination({
    id: "test",
    organizationId,
    name: "Test",
    kind: "local",
    endpoint: root,
  } as BackupDestinationRow);
const secretText = "private meeting notes ".repeat(5000);

describe("encrypted backups", () => {
  it("stores ciphertext that the offline recovery script opens", async () => {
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
    const output = join(root, "restored");
    execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(__dirname, "../scripts/decrypt-backup.ts"),
        "test",
        key,
        file,
        output,
      ],
      { env: { ...process.env, BETTER_AUTH_SECRET: SECRET } },
    );
    expect(await readFile(output)).toEqual(body);
  });

  it("opens a RAW AES256_GCM_HKDF_1MB fixture from Google Tink 1.16.1", async () => {
    const key = artifactKey(parts, "data.tar");
    const bytes = Buffer.from(
      "KETqlvLbWd8xX+brJ+VP3oAmRhdfsXoel+5i3gQhZA2sK6zfmruc3ERh/s3N8pbfEiTmk3gaEwp7cmdZxsz8+wHOc9zzyjcv8rQr",
      "base64",
    );
    const { openEncryptedBackup } = await import("../src/backup/common/encryption");
    const stream = Readable.from(Array.from(bytes, (b) => Buffer.from([b])));
    expect((await buffer(await openEncryptedBackup(stream, "test", key))).toString()).toBe(
      "Tink streaming test",
    );
  });

  it.each([0, 1, 1048520, 1048521, 2097080, 2097081])(
    "round trips %i bytes across segment boundaries",
    async (size) => {
      const key = artifactKey(parts, "data.tar");
      const body = randomBytes(size);
      const destination = store();
      const written = await destination.put(key, Readable.from([body]), { size });
      // Restore and transfer counters use payload bytes. Storage usage counts bytes on disk.
      expect(backupArtifactObjects({ key, sizeBytes: size }).get(key)).toBe(
        (await stat(join(root, key))).size,
      );
      expect(written.bytesWritten).toBe(size);
      expect((await destination.head(key))?.sizeBytes).toBe(size);
      expect((await buffer(await destination.get(key))).equals(body)).toBe(true);
    },
  );

  it("authenticates the workspace, object name, payload and final segment", async () => {
    const key = artifactKey(parts, "data.tar");
    const other = artifactKey(parts, "other.tar");
    const destination = store();
    await destination.put(key, Readable.from([randomBytes(1100000)]), {});
    const file = join(root, key);
    const original = await readFile(file);
    await expect(store("foreign").get(key)).rejects.toThrow("object identity");
    await writeFile(join(root, other), original);
    await expect(destination.get(other)).rejects.toThrow("object identity");
    await truncate(file, 1048576);
    await expect(destination.get(key)).rejects.toThrow("damaged");
    original[original.length - 1] ^= 1;
    await writeFile(file, original);
    await expect(buffer(await destination.get(key))).rejects.toThrow("damaged");
    original[45] ^= 1;
    await writeFile(file, original);
    await expect(destination.get(key)).rejects.toThrow("damaged");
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
    for (const run of [plain, first, second]) {
      for (const [key, bytes] of backupArtifactObjects(run)) {
        expect(bytes).toBe((await stat(join(root, key))).size);
      }
    }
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
    const destination = withEncryption({ put } as unknown as BackupDestination, "test");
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
