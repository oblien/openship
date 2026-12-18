import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DockerBackupExecutor } from "../src/backup/executors/docker";
import type { ServiceHandle } from "../src/backup/types";
import type { DockerRuntime } from "../src/runtime/docker";

it.each(["unreadable", "success", "overlay"])("local volume copy: %s", async mode => {
  const root = mkdtempSync(join(tmpdir(), "local-copy-"));
  try {
    for (const dir of ["from", "to", "stage", "tmp"]) mkdirSync(join(root, dir));
    writeFileSync(join(root, "to", "original"), "important");
    writeFileSync(join(root, "from", "new"), "replacement");
    const remove = vi.fn(async () => {});
    const createContainer = vi.fn(async ({ Cmd }: { Cmd: string[] }) => ({
      start: async () => {},
      wait: async () => {
        // A source can emit a valid tar stream and then report a read failure.
        const fail = "tar() { command tar \"$@\"; return 1; }; ";
        const command = Cmd[2]!.replace(/\/(from|to|tmp|stage)\b/g, "./$1");
        const run = spawnSync("sh", ["-c", (mode === "unreadable" ? fail : "") + command], { cwd: root });
        return { StatusCode: run.status };
      },
      logs: async () => Buffer.from("4"),
      remove,
    }));
    const runtime = { docker: { createContainer }, pullImage: async () => {} } as unknown as DockerRuntime;
    const executor = new DockerBackupExecutor(runtime);
    vi.spyOn(executor, "listSources").mockResolvedValue(
      ["src", "dst"].map(id => ({ id, source: id, type: "volume" as const, target: "/data" })),
    );
    const service = { name: "app" } as ServiceHandle;
    const copy = executor.copyVolumeLocal(service, "src", service, "dst", { clearTarget: mode !== "overlay" });
    if (mode === "unreadable") {
      await expect(copy).rejects.toThrow("Local volume copy failed");
      expect(readdirSync(join(root, "to"))).toEqual(["original"]);
      expect(readFileSync(join(root, "to", "original"), "utf8")).toBe("important");
    } else {
      await copy;
      expect(readFileSync(join(root, "to", "new"), "utf8")).toBe("replacement");
      expect(readdirSync(join(root, "to")).includes("original")).toBe(mode === "overlay");
    }
    expect(remove).toHaveBeenCalledWith(mode === "overlay" ? { force: true } : { force: true, v: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
