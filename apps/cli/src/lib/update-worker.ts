import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOnlyArgv, REEXEC_ENV } from "./update-reexec";

export const UPDATE_WORKER = "OPENSHIP_UPDATE_WORKER";

// Neither a PTY nor a pipe back to the parent may be the worker's output sink.
// Replacing the API closes its SSH session. Anonymous files survive that hangup
// and disappear when the last descriptor closes, even if the parent is killed.
function outputFile(path: string, stream: NodeJS.WriteStream) {
  const fd = openSync(path, "wx+", 0o600);
  unlinkSync(path);
  const buffer = Buffer.alloc(32 * 1024);
  let offset = 0;
  function flush() {
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, offset);
      if (!size) return;
      stream.write(Buffer.from(buffer.subarray(0, size)));
      offset += size;
    }
  }
  return { fd, flush };
}

/** Wait and mirror output while connected. The worker owns the entire cutover. */
export async function runUpdateWorker(
  invocation: { runtime: string; args: string[] },
  json: boolean,
  recover = false,
): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "openship-update-"));
  const outputs: ReturnType<typeof outputFile>[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    outputs.push(outputFile(join(dir, "stdout"), process.stdout));
    outputs.push(outputFile(join(dir, "stderr"), process.stderr));
    rmdirSync(dir);
    const child = spawn(invocation.runtime, applyOnlyArgv(invocation.args, json, recover), {
      detached: true,
      stdio: ["ignore", outputs[0].fd, outputs[1].fd],
      env: { ...process.env, [REEXEC_ENV]: "1", [UPDATE_WORKER]: "1" },
    });
    const flush = () => outputs.forEach((out) => out.flush());
    timer = setInterval(flush, 150);
    const status = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
    flush();
    return status;
  } finally {
    clearInterval(timer);
    for (const output of outputs) closeSync(output.fd);
    if (outputs.length < 2) rmdirSync(dir);
  }
}
