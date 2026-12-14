import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgliteLock } from "./pglite-lock";

const execute = promisify(execFile);
const setup = `import { createPgliteLock } from ${JSON.stringify(new URL("./pglite-lock.ts", import.meta.url).href)};
  const lock = createPgliteLock();
  await lock.acquire(process.argv[1], { waitMs: 0 });`;
const nodeArgs = (code: string, dir: string) => ["--import", "tsx", "--input-type=module", "-e", code, dir];

describe.skipIf(process.platform !== "darwin")("macOS database ownership across processes", () => {
  let root: string;
  let dir: string;
  let child: ChildProcess | undefined;
  const contender = createPgliteLock();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "openship-darwin-lock-"));
    dir = join(root, "data");
  });

  afterEach(async () => {
    contender.release();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    child = undefined;
    await rm(root, { recursive: true, force: true });
  });

  async function startHolder(watched: boolean) {
    child = spawn(process.execPath, nodeArgs(`${setup}
      process.on('SIGTERM', () => { lock.release(); process.exit(0); });
      setInterval(() => {}, 1000);
      process.send('ready');`, dir), {
      env: { ...process.env, OPENSHIP_DEV_LOCK_TAKEOVER: String(watched) },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    await once(child, "message", { signal: AbortSignal.timeout(5000) });
    return child;
  }

  it("preserves a live owner's guard and recovers after a crash even when the recorded PID is live", async () => {
    const holder = await startHolder(true);
    const path = `${dir}.lock`;
    const original = JSON.parse(await readFile(path, "utf8"));
    expect(original).toMatchObject({ pid: holder.pid, kernelLock: "darwin", watchParentPid: process.pid });
    expect(original.processStart).toBeTruthy();
    // This process is not a sibling from the owner's watcher.
    await expect(contender.acquire(dir, { waitMs: 0, takeover: true })).rejects.toThrow("already using");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(original);

    const exited = once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;
    // Model a later boot on which the saved PID belongs to a different process.
    await writeFile(path, JSON.stringify({ ...original, pid: process.pid }));
    await contender.acquire(dir, { waitMs: 0, takeover: false });
    expect(JSON.parse(await readFile(path, "utf8")).ownerId).not.toBe(original.ownerId);
  });

  it("allows sibling dev workers to hand off and leaves a non-watched owner running", async () => {
    const handoff = () => execute(process.execPath, nodeArgs(`${setup} lock.release();`, dir), {
      env: { ...process.env, OPENSHIP_DEV_LOCK_TAKEOVER: "true" }, timeout: 6000,
    });
    const watched = await startHolder(true);
    const path = `${dir}.lock`;
    const original = await readFile(path, "utf8");
    await writeFile(path, JSON.stringify({ ...JSON.parse(original), processStart: "previous-boot" }));
    await expect(handoff()).rejects.toThrow("already using");
    await writeFile(path, original);
    const exited = once(watched, "exit");
    await handoff();
    expect(await exited).toEqual([0, null]);

    const independent = await startHolder(false);
    await expect(handoff()).rejects.toThrow("already using");
    expect(independent.exitCode).toBeNull();
    expect(independent.signalCode).toBeNull();
  });

  it("preserves a legacy lock with a live PID during dev takeover", async () => {
    const path = `${dir}.lock`;
    // A live PID in an older record is insufficient evidence to signal its process.
    const legacy = JSON.stringify({ pid: 12345678, host: hostname(), startedAt: 1 });
    await writeFile(path, legacy);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      await expect(contender.acquire(dir, { waitMs: 0, takeover: true })).rejects.toThrow("already using");
      expect(await readFile(path, "utf8")).toBe(legacy);
      expect(kill.mock.calls).toEqual([[12345678, 0]]);
    } finally {
      kill.mockRestore();
    }
  });
});
