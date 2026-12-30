/** Verified empty sources are valid; missing sources must never be created by capture. */
import { spawnSync } from "node:child_process";
import {
  link,
  mkdir,
  mkdtemp,
  opendir,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { DockerRuntime } from "../src/runtime/docker";
import { FILTERED_IMAGE, filteredArchiveCommand } from "../src/backup/common/filtered-archive";
import { DockerBackupExecutor } from "../src/backup/executors/docker";
import { VolumeCopyProducer } from "../src/backup/producers/volume";
import type { ServiceHandle } from "../src/backup/types";

const SERVICE: ServiceHandle = {
  id: "svc_1",
  projectId: "prj_1",
  name: "optional-storage",
  image: "alpine:3",
  env: {},
  volumes: [],
  containerId: null,
  projectSlug: "backup-empty-regression",
  namespaceVolumes: false,
};

const dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const dockerRequired = process.env.RUN_DOCKER_E2E === "1";

describe.skipIf(!dockerAvailable && !dockerRequired)("Docker capture source existence", () => {
  let runtime: DockerRuntime;
  let executor: DockerBackupExecutor;
  let root: string;
  let containerId: string;
  const prefix = `openship-empty-${randomUUID()}`;
  const volumes = ["empty", "populated", "unavailable"].map((name) => `${prefix}-${name}`);

  beforeAll(async () => {
    if (!dockerAvailable) throw new Error("RUN_DOCKER_E2E=1 requires Docker");
    runtime = await DockerRuntime.create({ transport: "socket" });
    executor = new DockerBackupExecutor(runtime);
    await runtime.pullImage("alpine:3");
    root = await mkdtemp(join(tmpdir(), "openship-empty-source-"));
    for (const name of volumes.slice(0, 2)) await runtime.docker.createVolume({ Name: name });
    await runtime.docker.createVolume({
      Name: volumes[2],
      Driver: "local",
      DriverOpts: { type: "none", o: "bind", device: join(root, "missing-storage") },
    });
    const helper = await runtime.docker.createContainer({
      Image: "alpine:3",
      Cmd: ["sh", "-c", "echo important-data > /data/keep.txt"],
      HostConfig: { Binds: [`${volumes[1]}:/data`] },
    });
    try {
      await helper.start();
      expect((await helper.wait()).StatusCode).toBe(0);
    } finally {
      await helper.remove({ force: true });
    }
    const service = await runtime.docker.createContainer({
      Image: "alpine:3",
      Cmd: ["sleep", "300"],
      HostConfig: {
        Binds: [`${volumes[0]}:/optional`, `${root}:/empty-bind`, `${volumes[1]}:/data`],
      },
    });
    containerId = service.id;
    await service.start();
  }, 120_000);

  afterAll(async () => {
    if (containerId) await runtime.docker.getContainer(containerId).remove({ force: true });
    if (runtime)
      for (const name of volumes)
        await runtime.docker
          .getVolume(name)
          .remove()
          .catch(() => {});
    if (root) await rm(root, { recursive: true, force: true });
  });

  const collect = async (stdout: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stdout) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };

  it("captures empty named and bind sources alongside a populated sibling", async () => {
    const service = { ...SERVICE, containerId };
    const archives = new Map<string, Buffer>();
    for await (const artifact of VolumeCopyProducer.produce(service, executor, {
      compression: "gzip",
    })) {
      const bytes = await collect(artifact.stream);
      archives.set(String(artifact.metadata.volumeSource), bytes);
    }
    expect(archives.size).toBe(3);
    for (const source of [volumes[0], root]) {
      const bytes = archives.get(source)!;
      const listing = spawnSync("tar", ["-tzf", "-"], { input: bytes });
      expect(listing.status, listing.stderr.toString()).toBe(0);
      expect(listing.stdout.toString().trim()).toBe("./");
    }
    const restored = spawnSync("tar", ["-xzOf", "-", "./keep.txt"], {
      input: archives.get(volumes[1]),
    });
    expect(restored.status, restored.stderr.toString()).toBe(0);
    expect(restored.stdout.toString()).toBe("important-data\n");
  });

  it.each([true, false])(
    "handles a disappearing sibling (excluded: %s)",
    async (excluded) => {
      // Both names fit in one readdir buffer. Backpressure on the first file holds
      // the walker between listing the second name and looking it up (#2268).
      const dir = await mkdtemp(join(root, "race-"));
      try {
        for (const name of ["a.sqlite3-wal", "b.sqlite3-wal"]) await writeFile(join(dir, name), "");
        const names: string[] = [];
        for await (const entry of await opendir(dir)) names.push(entry.name);
        const [first, second] = names;
        await truncate(join(dir, first), 16 * 1024 * 1024);
        const pattern = excluded
          ? `./${basename(dir)}/${second.split("-")[0]}*`
          : "./other.sqlite3*";
        const { stdout, awaitExit } = await executor.streamPath({ ...SERVICE, containerId }, root, {
          compression: "none",
          exclude: [pattern],
        });
        let bytes = 0;
        for await (const chunk of stdout) {
          // Wait for file data, not just the directory headers.
          if (bytes < 65536 && bytes + chunk.length >= 65536) await rm(join(dir, second));
          bytes += chunk.length;
        }
        const exit = await awaitExit;
        if (excluded) {
          expect(exit.code, exit.stderr).toBe(0);
          expect(bytes).toBeGreaterThan(16 * 1024 * 1024);
        } else {
          expect(exit.code).not.toBe(0);
          expect(exit.stderr).toContain(second);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it.each([
    { depth: 520, nofile: 1024 },
    { depth: 1000, nofile: 4096 },
  ])(
    "captures sibling subtrees at depth $depth under a $nofile descriptor limit",
    async ({ depth, nofile }) => {
      await runtime.pullImage(FILTERED_IMAGE);
      // Use a container-local tree to avoid the host's path length limit.
      // Two subtrees force a return to the parent regardless of readdir order.
      const setup = String.raw`
import os, sys
from pathlib import Path
os.chdir('/mnt')
for level in range(int(sys.argv[1])):
    os.mkdir('d')
    os.chdir('d')
    if level == 40:
        os.mkdir('side')
        Path('side/keep').write_text('sibling\n')
Path('keep').write_text('leaf\n')
Path('omit.tmp').write_text('excluded\n')
os.execvp(sys.argv[2], sys.argv[2:])
`;
      const capture = spawnSync("docker", [
        "run",
        "--rm",
        "--network=none",
        "--tmpfs=/mnt",
        `--ulimit=nofile=${nofile}:${nofile}`,
        FILTERED_IMAGE,
        "python3",
        "-I",
        "-S",
        "-c",
        setup,
        String(depth),
        ...filteredArchiveCommand(".", ["*.tmp"], "gzip"),
      ]);
      expect(capture.status, capture.stderr.toString()).toBe(0);
      const listing = spawnSync("tar", ["-tzf", "-"], {
        input: capture.stdout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      });
      expect(listing.status, listing.stderr).toBe(0);
      const files = listing.stdout.split("\n").filter((name) => name && !name.endsWith("/"));
      expect(files.sort()).toEqual([
        `./${"d/".repeat(depth)}keep`,
        `./${"d/".repeat(41)}side/keep`,
      ]);
      const restored = spawnSync("tar", ["-xzOf", "-"], { input: capture.stdout });
      expect(restored.status, restored.stderr.toString()).toBe(0);
      expect(restored.stdout.toString().trim().split("\n").sort()).toEqual(["leaf", "sibling"]);
    },
    120_000,
  );

  it("preserves tar glob scope, hidden files and links with gzip exclusions", async () => {
    const dir = await mkdtemp(join(root, "files-"));
    await mkdir(join(dir, "cache"));
    await writeFile(join(dir, "cache", "secret"), "skip");
    await writeFile(join(dir, "omit.tmp"), "skip");
    await writeFile(join(dir, "archive.sqlite3-shm"), "nested");
    await writeFile(join(root, "archive.sqlite3-shm"), "skip");
    await link(join(dir, "archive.sqlite3-shm"), join(dir, ".hidden"));
    await symlink("cache", join(dir, "shortcut"));
    const { stdout, awaitExit } = await executor.streamPath({ ...SERVICE, containerId }, root, {
      compression: "gzip",
      exclude: ["./archive.sqlite3*", "*.tmp", "cache"],
    });
    const bytes = await collect(stdout);
    const exit = await awaitExit;
    expect(exit.code, exit.stderr).toBe(0);
    const dst = await mkdtemp(join(tmpdir(), "openship-filtered-"));
    try {
      const restored = spawnSync("tar", ["-xzf", "-", "-C", dst], { input: bytes });
      expect(restored.status, restored.stderr.toString()).toBe(0);
      const sub = join(dst, basename(dir));
      expect(await readdir(dst)).toEqual([basename(dir)]);
      expect((await readdir(sub)).sort()).toEqual([".hidden", "archive.sqlite3-shm", "shortcut"]);
      expect(await readFile(join(sub, ".hidden"), "utf8")).toBe("nested");
      expect((await stat(join(sub, ".hidden"))).nlink).toBe(2);
      expect(await readlink(join(sub, "shortcut"))).toBe("cache");
    } finally {
      await rm(dst, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
      await rm(join(root, "archive.sqlite3-shm"), { force: true });
    }
  }, 120_000);

  it("rejects a volume absent from this daemon without creating it", async () => {
    const name = `${prefix}-wrong-host`;
    const service = { ...SERVICE, volumes: [`${name}:/data`] };
    await expect(
      executor.streamPath(service, `${name}-0`, { compression: "gzip" }),
    ).rejects.toThrow();
    await expect(runtime.docker.getVolume(name).inspect()).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("rejects a missing bind path without creating a directory", async () => {
    const missing = join(root, "missing-bind");
    const service = { ...SERVICE, volumes: [`${missing}:/data`] };
    await expect(
      executor.streamPath(service, `${missing}-0`, { compression: "gzip" }),
    ).rejects.toThrow();
    await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an existing volume whose backing storage is unavailable", async () => {
    const name = volumes[2];
    const service = { ...SERVICE, volumes: [`${name}:/data`] };
    await expect(
      executor.streamPath(service, `${name}-0`, { compression: "gzip" }),
    ).rejects.toThrow();
  });
});
