import { diagnostics } from "@repo/core/diagnostics";
import { AppError, managedDestination, sameManagedDestination, type LogEntry } from "@repo/core";
import type { Project, Deployment } from "@repo/db";
import type { RuntimeLogStreamOptions } from "@repo/adapters";
import type { DeploymentConfigSnapshot } from "../../deployments/build.service";

/** Resolve only the organization's published AWS binding. The deployment ID,
 * log group, stream prefix and CloudWatch dimensions are never caller inputs. */
export async function composeMonitor(project: Project, deployment: Deployment) {
  const meta = deployment.meta as DeploymentConfigSnapshot | null;
  if (meta?.deployTarget !== "aws" || meta.awsRelease?.kind !== "compose") return;
  const active = managedDestination(meta);
  const saved = managedDestination(project);
  const release = meta.awsPublication;
  if (
    !active ||
    active.provider !== "aws" ||
    !saved ||
    !sameManagedDestination(active, saved) ||
    !release?.resource ||
    !release.revision ||
    project.id !== deployment.projectId ||
    project.organizationId !== deployment.organizationId ||
    project.activeDeploymentId !== deployment.id
  )
    throw new AppError(
      "The active AWS release does not match this project.",
      409,
      "HOSTING_RELEASE_MISMATCH",
    );
  const { resolveCloudAccount } = await import("../../credentials/cloud-account");
  const { capabilities } = await resolveCloudAccount(
    project.organizationId,
    active.credentialId,
    active.region,
  );
  if (capabilities.provider !== "aws" || !capabilities.composeObservability)
    throw new AppError(
      "The connected account cannot monitor this AWS release.",
      409,
      "HOSTING_MONITORING_UNAVAILABLE",
    );
  const monitor = capabilities.composeObservability;
  return {
    metrics: (from: number, to: number, periodSeconds: number, live = false) =>
      monitor.metrics(project.id, from, to, periodSeconds, release, live),
    async logs(tail = 200, service?: string) {
      const lines = await monitor.logs(project.id, { tail, service, release });
      return lines.map((line) => line.entry);
    },
    async stream(
      onLog: (entry: LogEntry) => void,
      opts?: RuntimeLogStreamOptions,
      service?: string,
    ) {
      const controller = new AbortController();
      const seen = new Set<string>();
      let since = Date.now();
      let timer: ReturnType<typeof setTimeout>;
      const read = async (first: boolean) => {
        const start = Date.now();
        const lines = await monitor.logs(project.id, {
          release,
          service,
          signal: controller.signal,
          tail: first ? (opts?.tail ?? 200) : 10_000,
          since: first ? undefined : since,
        });
        if (controller.signal.aborted) return;
        for (const { id, entry } of lines) {
          if (seen.has(id)) continue;
          seen.add(id);
          onLog(entry);
        }
        // CloudWatch ingestion is asynchronous. Re-read an overlapping window
        // and deduplicate by event ID, preserving identical lines at the same time.
        since = Math.max(since, start - 30_000);
        while (seen.size > 20_000) seen.delete(seen.values().next().value!);
        timer = setTimeout(() => {
          read(false).catch((error) => {
            if (controller.signal.aborted) return;
            diagnostics.warn("aws-monitoring", "The CloudWatch log stream stopped.");
            if (opts?.onEnd)
              opts.onEnd(new Error("AWS log stream failed"));
            else
              onLog({
                timestamp: new Date().toISOString(),
                level: "error",
                message: "The CloudWatch log stream stopped. Reconnect to retry.",
              });
          });
        }, 5000);
        timer.unref();
      };
      await read(true);
      return {
        serverId: null,
        cleanup() {
          controller.abort();
          clearTimeout(timer);
        },
      };
    },
  };
}
