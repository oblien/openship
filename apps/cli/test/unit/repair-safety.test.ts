import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPgliteLock } from "@repo/db/lock";

const { stop, startService, select, deepHeal } = vi.hoisted(() => ({
  stop: vi.fn(), startService: vi.fn(), select: vi.fn(), deepHeal: vi.fn(),
}));
vi.mock("../../src/lib/service", () => ({
  stop, serviceStatus: () => ({ running: false }), restart: vi.fn(),
}));
vi.mock("../../src/commands/up", () => ({ startService }));
vi.mock("../../src/lib/ship-client", () => ({
  isNativeMode: () => false, getRemoteClient: () => ({ http: { apiUrl: "http://localhost" } }),
}));
vi.mock("@clack/prompts", () => ({
  spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
  log: { warn: vi.fn() }, select, isCancel: () => false,
}));
vi.mock("../../src/lib/heal", async (original) => ({
  ...await original<typeof import("../../src/lib/heal")>(), hasResetwal: () => true, deepHeal,
}));

const WAL = "pg_wal/000000010000000000000001";
let home: string;
let data: string;
let reachable: boolean;
let healthy: boolean;
let lock: ReturnType<typeof createPgliteLock>;

function snapshot(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path.slice(dir.length), entry.isDirectory() ? null : readFileSync(path).toString("hex")];
    }).sort();
}

async function run<T>(operation: () => Promise<T>): Promise<T> {
  const pending = operation();
  // Attach rejection handling before advancing the shutdown poll.
  const settled = pending.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.runAllTimersAsync();
  const result = await settled;
  if ("error" in result) throw result.error;
  return result.value;
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  home = mkdtempSync(join(tmpdir(), "openship-repair-"));
  data = join(home, "data");
  vi.stubEnv("OPENSHIP_HOME", home);
  vi.stubEnv("PGLITE_DATA_DIR", data);
  vi.stubEnv("OPENSHIP_JSON", "1");
  mkdirSync(join(data, "pg_wal"), { recursive: true });
  writeFileSync(join(data, WAL), "wal");
  writeFileSync(join(data, "postmaster.pid"), "-42\n");
  writeFileSync(join(home, "internal-token"), "fixture-token");
  reachable = false;
  healthy = false;
  lock = createPgliteLock();
  stop.mockReturnValue({ detail: "fixture stop" });
  startService.mockImplementation(async () => { reachable = true; });
  vi.stubGlobal("fetch", vi.fn(async () =>
    Response.json({ db: { ok: healthy } }, { status: reachable ? 200 : 503 }),
  ));
});

afterEach(() => {
  lock.release();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it.each(["answering", "unreachable"])("guided repair preserves bytes with an %s survivor", async (signal) => {
  const { runRepair } = await import("../../src/lib/repair");
  reachable = signal === "answering";
  healthy = true;
  if (!reachable) await lock.acquire(data);
  const before = snapshot(home);
  const result = await run(runRepair);
  expect(snapshot(home)).toEqual(before);
  expect(result).toMatchObject({ healed: false, backupDir: null });
  expect(result.detail).toMatch(/still answering|already using/i);
  expect(startService).not.toHaveBeenCalled();
});

it.each(["deep", "restore", "fresh"])("guided %s refuses when the restarted API survives the next stop", async (choice) => {
  const { runRepair } = await import("../../src/lib/repair");
  let before: ReturnType<typeof snapshot> = [];
  select.mockImplementation(() => {
    before = snapshot(home);
    return choice;
  });
  const result = await run(runRepair);
  expect(snapshot(home)).toEqual(before);
  expect(result).toMatchObject({ healed: false });
  expect(result.detail).toMatch(/still answering/i);
  expect(deepHeal).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledTimes(2);
  expect(startService).toHaveBeenCalledTimes(1);
});

it.each(["answering", "unreachable"])("doctor --fix prints only a JSON failure with an %s survivor", async (signal) => {
  const { doctorCommand } = await import("../../src/commands/doctor");
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const consoleLog = vi.spyOn(console, "log").mockImplementation((line) => { process.stdout.write(`${line}\n`); });
  reachable = signal === "answering";
  if (!reachable) await lock.acquire(data);
  const before = snapshot(home);
  await expect(run(() => doctorCommand.parseAsync(["--fix"], { from: "user" }))).rejects.toMatchObject({ code: 1 });
  consoleLog.mockRestore();
  expect(snapshot(home)).toEqual(before);
  expect(JSON.parse(stdout.mock.calls.map(([chunk]) => chunk).join(""))).toMatchObject({
    healed: false, backupDir: null, detail: expect.stringMatching(/still answering|already using/i),
  });
  expect(startService).not.toHaveBeenCalled();
});

it.each(["normal stop", "crash"])("guided repair continues after a %s", async (state) => {
  const { runRepair } = await import("../../src/lib/repair");
  if (state === "normal stop") {
    reachable = true;
    await lock.acquire(data);
    stop.mockImplementation(() => {
      reachable = false;
      lock.release();
      return { detail: "fixture stop" };
    });
  } else {
    // A crashed kernel-lock owner can leave metadata whose PID now belongs to a live process.
    writeFileSync(data + ".lock", JSON.stringify({
      pid: process.platform === "win32" ? 2147483647 : process.pid,
      host: hostname(),
      kernelLock: process.platform === "darwin" ? "darwin" : process.platform === "linux" || undefined,
    }));
  }
  healthy = true;
  const result = await run(runRepair);
  expect(result.healed).toBe(true);
  expect(readFileSync(join(result.backupDir!, WAL), "utf8")).toBe("wal");
  expect(snapshot(data)).toEqual([["/pg_wal", null]]);
  expect(startService).toHaveBeenCalledTimes(1);
});

it("restarts the service when deep repair throws", async () => {
  const { runRepair } = await import("../../src/lib/repair");
  deepHeal.mockImplementation(() => { throw new Error("pg_resetwal failed"); });
  select.mockResolvedValue("deep");
  healthy = false;
  stop.mockImplementationOnce(() => ({ detail: "fixture stop" }))
    .mockImplementationOnce(() => {
      reachable = false;
      return { detail: "fixture stop" };
    });

  const result = await run(runRepair);

  expect(result).toMatchObject({ healed: false, detail: expect.stringMatching(/pg_resetwal failed/) });
  expect(startService).toHaveBeenCalledTimes(2);
});
