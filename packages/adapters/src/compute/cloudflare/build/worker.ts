import { createHash } from "node:crypto";
import { PassThrough, addAbortSignal, type Readable } from "node:stream";
import { finished } from "node:stream/promises";
import Dockerode from "dockerode";
import { resolveDockerTransport } from "../../../runtime/docker-transport";
import { prepareDockerImage } from "../../../runtime/docker-image-preparation";
import { startExecStream, daemonConnectionFrom } from "../../../runtime/docker-exec-stream";
import { demuxDockerStream } from "../../../runtime/docker-demux";
import { MAX_OUTPUT_BYTES } from "./output";

const image = "node:24-bookworm";
const ownershipLabel = "openship.cloudflare.build";
const identifier = (projectId: string, deploymentId: string) =>
  createHash("sha256")
    .update(JSON.stringify([projectId, deploymentId]))
    .digest("hex");
const name = (key: string) => "openship-cf-" + key.slice(0, 32);

async function localDocker() {
  // Share socket discovery and the Cloud control plane's host execution policy.
  const transport = resolveDockerTransport();
  const docker = new Dockerode(await transport.establish());
  try {
    await docker.ping();
  } catch (cause) {
    throw new Error(
      "Cloudflare builds require Docker on the OpenShip host. " + transport.unreachableHint,
      { cause },
    );
  }
  return docker;
}

export async function cancelCloudflareBuild(projectId: string, deploymentId: string) {
  const docker = await localDocker();
  const key = identifier(projectId, deploymentId);
  try {
    const current = await docker.getContainer(name(key)).inspect();
    if (current.Config.Labels?.[ownershipLabel] !== key)
      throw new Error("The Cloudflare build container belongs to another deployment.");
    await docker.getContainer(current.Id).remove({ force: true, v: true });
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 404) throw error;
  }
}

export async function createWorker(
  projectId: string,
  deploymentId: string,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const key = identifier(projectId, deploymentId);
  const docker = await localDocker();
  const prepared = await prepareDockerImage(
    image,
    { signal },
    {
      inspect: (ref) => docker.getImage(ref).inspect(),
      async pull(ref) {
        progress("Downloading the Cloudflare build image · " + ref);
        const stream = await docker.pull(ref);
        addAbortSignal(signal, stream as Readable);
        await new Promise<void>((resolve, reject) => {
          docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()));
        });
      },
    },
  );
  signal.throwIfAborted();
  // No host mounts, daemon socket or cloud credentials. Expire orphaned workers
  // even after a controller crash. Only the build container has writable space.
  const container = await docker.createContainer({
    name: name(key),
    Labels: { [ownershipLabel]: key },
    Image: prepared.imageId,
    User: "node",
    WorkingDir: "/home/node",
    Cmd: ["sleep", "3600"],
    HostConfig: {
      AutoRemove: true,
      Init: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Memory: 4 * 1024 ** 3,
      NanoCpus: 2e9,
      PidsLimit: 512,
      LogConfig: { Type: "none", Config: {} },
    },
  });

  async function remove() {
    try {
      await container.remove({ force: true, v: true });
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
  }
  try {
    signal.throwIfAborted();
    await container.start();
  } catch (error) {
    await remove();
    throw error;
  }

  async function run(step: string, script: string, input: unknown, capture = false) {
    signal.throwIfAborted();
    const exec = await container.exec({
      Cmd: ["node", "--input-type=commonjs", "-e", script],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const stream = await startExecStream(
      daemonConnectionFrom(docker),
      (exec as unknown as { id: string }).id,
      { tty: false, stdin: true },
    );
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    const chunks: Buffer[] = [];
    let size = 0;
    const print = (source: PassThrough) => {
      let pending = "";
      source.setEncoding("utf8");
      source.on("data", (chunk: string) => {
        const lines = (pending + chunk).split(/\r?\n|\r/);
        pending = lines.pop()!.slice(-8192);
        for (const line of lines) if (line) progress(line.slice(0, 8192));
      });
      source.on("end", () => {
        if (pending) progress(pending);
      });
    };
    print(stderr);
    if (!capture) print(stdout);
    else
      stdout.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > MAX_OUTPUT_BYTES)
          stream.destroy(new Error("Cloudflare build output exceeds the package size limit."));
        else chunks.push(chunk);
      });
    try {
      // Input travels on stdin, never in Docker metadata, environment or argv.
      // Bind completion first so even immediate cancellation is observed.
      let streamError: Error | undefined;
      stdout.on("error", (error) => {
        // diagnostics-ignore: Forward the output failure to the stream consumer.
        stream.destroy(error);
      });
      demuxDockerStream(stream, stdout, stderr, (error) => {
        streamError = error;
        stream.destroy(error);
      });
      const done = finished(stream, { signal, cleanup: true });
      stream.end(JSON.stringify(input));
      stream.resume();
      await done;
      if (streamError) throw streamError;
      const { ExitCode } = await exec.inspect();
      if (ExitCode !== 0) throw new Error(step + " failed (exit " + ExitCode + ").");
      return Buffer.concat(chunks, size);
    } finally {
      stream.destroy();
      stdout.end();
      stderr.end();
    }
  }
  return { run, remove };
}
