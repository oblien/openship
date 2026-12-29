import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DockerBackupExecutor } from "../src/backup/executors/docker";
import type { ServiceHandle } from "../src/backup/types";
import type { DockerRuntime } from "../src/runtime/docker";

function fixture(prelude = "") {
  const root = mkdtempSync(join(tmpdir(), "local-copy-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["from", "mnt", "restore"]) mkdirSync(join(root, dir));
  const target = join(root, "mnt");
  writeFileSync(join(target, ".original"), "important");
  writeFileSync(join(root, "from", "new"), "replacement");
  const inspect = vi.fn(async () => ({}));
  const remove = vi.fn(async () => {});
  const createContainer = vi.fn(async ({ Cmd }: { Cmd: string[] }) => {
    let output: Buffer;
    return {
      start: async () => {},
      wait: async () => {
        const command = Cmd[2]!.replace(/\/(from|mnt|restore)\b/g, "./$1");
        const run = spawnSync(Cmd[0]!, [Cmd[1]!, prelude + "\n" + command], { cwd: root });
        output = Buffer.concat([run.stderr, run.stdout]);
        return { StatusCode: run.status };
      },
      logs: async () => output,
      remove,
    };
  });
  const docker = { createContainer, getVolume: () => ({ inspect }) };
  const runtime = { docker, pullImage: async () => {} } as unknown as DockerRuntime;
  const executor = new DockerBackupExecutor(runtime);
  vi.spyOn(executor, "listSources").mockResolvedValue(
    ["src", "dst"].map(id => ({ id, source: id, type: "volume" as const, target: "/data" })),
  );
  const service = { name: "app" } as ServiceHandle;
  const copy = (clearTarget = true, to = "dst") =>
    executor.copyVolumeLocal(service, "src", service, to, { clearTarget });
  return { copy, createContainer, inspect, remove, target };
}

it.each([
  // Both producers can emit a valid archive and still report a failed read.
  ["source read", 'tar() { command tar "$@"; return 1; }'],
  ["staged read", 'cat() { command cat "$@"; return 1; }'],
  // BusyBox find can report success when a child could not be removed.
  ["incomplete cleanup", 'find() { case "$*" in *-delete*|*-exec*) return 0 ;; esac; command find "$@"; }'],
  ["failed cleanup check", 'find() { case "$*" in *-print*) return 1 ;; esac; return 0; }'],
])("stops before extraction on %s", async (_, prelude) => {
  const { copy, remove, target } = fixture(prelude);
  await expect(copy()).rejects.toThrow("Local volume copy failed");
  expect(readdirSync(target)).toEqual([".original"]);
  expect(readFileSync(join(target, ".original"), "utf8")).toBe("important");
  expect(remove).toHaveBeenCalledWith({ force: true, v: true });
});

it("propagates an overlay source failure even when extraction succeeds", async () => {
  const { copy, remove } = fixture('tar() { command tar "$@"; [ "$2" != "./from" ]; }');
  await expect(copy(false)).rejects.toThrow("volume read failed");
  expect(remove).toHaveBeenCalledWith({ force: true });
});

it.each([true, false])("copies the volume with clearTarget=%s", async clearTarget => {
  const { copy, createContainer, remove, target } = fixture();
  await copy(clearTarget);
  expect(readFileSync(join(target, "new"), "utf8")).toBe("replacement");
  expect(readdirSync(target).includes(".original")).toBe(!clearTarget);
  expect(createContainer).toHaveBeenCalledWith(expect.objectContaining({
    NetworkDisabled: true,
    HostConfig: expect.objectContaining({
      Mounts: [expect.objectContaining({ Source: "src", Target: "/from", ReadOnly: true })],
    }),
  }));
  expect(remove).toHaveBeenCalledWith(clearTarget ? { force: true, v: true } : { force: true });
});

it("refuses a missing named source before Docker can create an empty volume", async () => {
  const { copy, inspect, createContainer } = fixture();
  inspect.mockRejectedValueOnce(new Error("Missing source volume"));
  await expect(copy()).rejects.toThrow("Missing source volume");
  expect(createContainer).not.toHaveBeenCalled();
});

it("refuses to copy a volume onto itself", async () => {
  const { copy, createContainer } = fixture();
  await expect(copy(true, "src")).rejects.toThrow(/itself/);
  expect(createContainer).not.toHaveBeenCalled();
});
