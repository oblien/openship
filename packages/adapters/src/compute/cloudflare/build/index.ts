import { safeReleasePath, validNodeReleaseEntry, type DeploymentPhaseTiming } from "@repo/core";
import type { ManagedReleaseRequest } from "../../managed-release";
import { createWorker } from "./worker";
import { checkout } from "./checkout";
import { probe, install, build, bundle, bundleNative, collect } from "./scripts";
import { decodeOutput, type CloudflareBuildOutput } from "./output";

export { cancelCloudflareBuild } from "./worker";
export type { CloudflareBuildOutput } from "./output";

export type CloudflareBuildRequest = Pick<
  ManagedReleaseRequest,
  | "projectId"
  | "deploymentId"
  | "port"
  | "instructions"
  | "checkout"
  | "buildEnv"
  | "signal"
  | "progress"
  | "onPhaseMeasured"
>;

/** Build in a disposable worker, then return the validated bundle to the
 * publishing adapter. Checkout, build and deployment each have distinct secrets. */
export async function buildCloudflare(
  request: CloudflareBuildRequest,
): Promise<CloudflareBuildOutput> {
  const { projectId, deploymentId, progress } = request;
  // Keep account targets on the controller. The builder only compares source declarations.
  const instructions = {
    ...request.instructions,
    events: request.instructions.events?.config,
    storage: request.instructions.storage?.map(({ kind, binding, sourceId, sourceName }) =>
      ({ kind, binding, sourceId, sourceName })),
  };
  if (
    !safeReleasePath(instructions.root) ||
    !safeReleasePath(instructions.output) ||
    !validNodeReleaseEntry(instructions.entrypoint)
  )
    throw new Error("Use repository-relative Cloudflare build paths.");
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(55 * 60_000)]);
  async function timed<T>(phase: DeploymentPhaseTiming["phase"], execute: () => Promise<T>) {
    signal.throwIfAborted();
    const start = Date.now();
    try {
      return await execute();
    } finally {
      request.onPhaseMeasured?.(phase, Date.now() - start);
    }
  }
  progress("Preparing an isolated Node.js 24 builder for Cloudflare Workers");
  const worker = await timed("workerProvision", () =>
    createWorker(projectId, deploymentId, signal, progress),
  );
  try {
    await timed("sourceCheckout", async () => {
      const source = await request.checkout(signal);
      progress(
        source.method === "archive"
          ? "Downloading the authorized commit archive"
          : "Checking out the selected Git commit",
      );
      await worker.run("Source checkout", checkout, source);
    });
    const kind = (
      await worker.run("Detecting the framework", probe, instructions, true)
    ).toString();
    if ((instructions.storage?.length || instructions.events) && kind !== "native")
      throw new Error("Managed bindings require a native Cloudflare Worker.");
    if (kind !== "static" && kind !== "node" && kind !== "vinext" && kind !== "opennext" && kind !== "native")
      throw new Error("Unsupported Cloudflare build kind.");
    const settings = { ...instructions, port: request.port, kind };
    const input = { ...settings, env: request.buildEnv };
    if (instructions.install.trim() || kind === "vinext") {
      progress("Installing build dependencies");
      await timed("installCommand", () => worker.run("Dependency installation", install, input));
    }
    if (instructions.build.trim() || kind === "vinext" || kind === "opennext") {
      progress(
        kind === "vinext"
          ? "Building Next.js with vinext for Cloudflare Workers"
          : kind === "opennext"
            ? "Building Next.js with OpenNext for Cloudflare Workers"
            : "Running the project build",
      );
      await timed("buildCommand", () => worker.run("Project build", build, input));
    }
    if (kind === "native") {
      progress("Bundling the native Cloudflare Worker");
      await worker.run("Native Worker packaging", bundleNative, settings);
    } else if (kind === "node" || kind === "opennext") {
      progress("Bundling the Worker with Wrangler");
      await worker.run("Worker packaging", bundle, settings);
    }
    progress("Reading Cloudflare build output");
    const output = decodeOutput(
      await worker.run("Reading Worker output", collect, settings, true),
      kind,
    );
    signal.throwIfAborted();
    progress(
      "Prepared " +
        output.assets.length +
        " static assets and " +
        output.modules.length +
        " Worker modules",
    );
    return output;
  } finally {
    await worker.remove();
  }
}
