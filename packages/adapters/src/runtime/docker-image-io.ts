import type { Readable } from "node:stream";
import type Dockerode from "dockerode";
import { shellQuote, splitImageTag } from "@repo/core";
import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import type { CommandExecutor } from "../types";
import type { DockerTransport } from "./docker-transport";

interface ImageHost {
  docker: Dockerode;
  kind: DockerTransport["kind"];
  executor?: CommandExecutor;
}

/** Docker reports the final repository tag or, for an untagged archive, the new daemon's image ID. */
function parseLoadedImageRef(output: string): string | undefined {
  const matches = [...(output || "").matchAll(/Loaded image(?: ID)?:\s*(\S+)/gi)];
  return matches.length ? matches[matches.length - 1][1].trim() : undefined;
}

export async function dockerImageExists({ docker, executor }: ImageHost, ref: string): Promise<boolean> {
  try {
    if (executor) {
      const out = await executor.exec(`docker image inspect ${shellQuote(ref)} >/dev/null 2>&1 && echo yes || true`);
      return out.trim() === "yes";
    }
    await docker.getImage(ref).inspect();
    return true;
  } catch (error) {
    observeCaughtError(error, "adapters/runtime/docker-image-io");
    return false;
  }
}

/** Only SSH uses a raw command for export. Cloud needs the backpressure of the Docker binary bridge. */
export async function saveDockerImage({ docker, kind, executor }: ImageHost, ref: string) {
  if (kind === "ssh" && executor?.rawExec) {
    const { stdout, stderr, onClose } = await executor.rawExec(`docker save ${shellQuote(ref)}`);
    let stderrBuf = "";
    stderr.on("data", (c: Buffer) => {
      stderrBuf += c.toString();
      if (stderrBuf.length > 16 * 1024) stderrBuf = stderrBuf.slice(-16 * 1024);
    });
    stderr.resume();
    return { stdout, awaitExit: onClose.then((code) => ({ code, stderr: stderrBuf.trim() })) };
  }
  const stdout = (await docker.getImage(ref).get()) as unknown as Readable;
  const awaitExit = new Promise<{ code: number; stderr: string }>((resolve, reject) => {
    stdout.on("end", () => resolve({ code: 0, stderr: "" }));
    stdout.on("error", reject);
  });
  return { stdout, awaitExit };
}

export async function loadDockerImage({ docker, executor }: ImageHost, body: Readable): Promise<string | undefined> {
  if (executor?.execWithInput) {
    const { code, stderr, stdout } = await executor.execWithInput("docker load", body);
    if (code !== 0)
      throw new Error(`docker load exited ${code}${stderr ? `: ${stderr.slice(0, 500)}` : ""}`);
    return parseLoadedImageRef(stdout);
  }
  const stream = await docker.loadImage(body);
  let loadOutput = "";
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(
      stream as NodeJS.ReadableStream,
      (err) => (err ? reject(err) : resolve()),
      (ev: { stream?: string }) => {
        if (ev?.stream) loadOutput += ev.stream;
      },
    );
  });
  return parseLoadedImageRef(loadOutput);
}

export async function tagDockerImage({ docker, executor }: ImageHost, source: string, target: string): Promise<void> {
  if (source === target) return;
  if (executor) {
    await executor.exec(`docker tag ${shellQuote(source)} ${shellQuote(target)}`);
    return;
  }
  await docker.getImage(source).tag(splitImageTag(target));
}
