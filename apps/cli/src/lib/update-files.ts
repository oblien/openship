import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

// Never unlink a live launcher or symlink. Publish its complete replacement on the same volume.
function replace(path: string, prepare: (tmp: string) => void) {
  const tmp = path + "." + randomUUID();
  try {
    prepare(tmp);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function atomicWrite(path: string, data: string, mode = 0o600) {
  replace(path, tmp => writeFileSync(tmp, data, { flag: "wx", mode }));
}

export function atomicLink(path: string, target: string) {
  replace(path, tmp => symlinkSync(target, tmp));
}

function acquireLock(lock: string) {
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid update lock. Check " + lock);
    try {
      process.kill(pid, 0);
      throw new Error("An OpenShip update is already running.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      rmSync(lock);
    }
  }
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
}

export async function withUpdateLock<T>(lock: string, fn: () => T | Promise<T>): Promise<T> {
  acquireLock(lock);
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}
