import type { ContainerInfo } from "../types";
import type { DockerContainerSummary, DockerPortBinding } from "./types";
import type Dockerode from "dockerode";
import type { ContainerStabilitySample } from "./stability";

/** Shared inspect normalization for deployment stability and environment Apply. */
export function stabilitySampleFromDockerInspect(data: Dockerode.ContainerInspectInfo): ContainerStabilitySample {
  const rawState = (data.State?.Status ?? "").toLowerCase().trim();
  let state: ContainerStabilitySample["state"] = "unknown";
  if ((["created", "running", "restarting", "paused", "exited", "dead", "removing"] as const).includes(rawState as never)) {
    state = rawState as ContainerStabilitySample["state"];
  } else if (!rawState) {
    if (data.State?.Paused) state = "paused";
    else if (data.State?.Restarting) state = "restarting";
    else if (data.State?.Running) state = "running";
    else if (data.State?.Running === false) state = "exited";
  }
  const rawHealth = (data.State?.Health?.Status ?? "").toLowerCase().trim();
  const health = rawHealth === "healthy" || rawHealth === "unhealthy" || rawHealth === "starting" ? rawHealth : null;
  // Pausing closes Docker's monitor and sets unhealthy without a failed probe.
  // On resume it waits a full interval. Docker durations are ns; both defaults are 30s.
  const evidence = data.State?.Health;
  const check = data.Config?.Healthcheck;
  const pendingProbeMs = health === "unhealthy" && evidence?.FailingStreak === 0 && evidence.Log?.at(-1)?.ExitCode === 0
    ? ((check?.Interval || 30_000_000_000) + (check?.Timeout || 30_000_000_000)) / 1e6
    : undefined;
  return {
    state,
    exitCode: typeof data.State?.ExitCode === "number" ? data.State.ExitCode : null,
    restartCount: typeof data.RestartCount === "number" ? data.RestartCount : 0,
    health,
    pendingProbeMs,
    errorLine: data.State?.Error?.trim() ? data.State.Error.trim() : null,
    oomKilled: data.State?.OOMKilled === true,
    restartPolicy: data.HostConfig?.RestartPolicy?.Name ?? null,
  };
}

/** Docker keeps Running=true while paused or restarting. Those flags, and an
 * unhealthy verdict, take precedence in both inventory and individual reads. */
export function dockerContainerStatus(
  rawState: string,
  details: { running?: boolean; paused?: boolean; restarting?: boolean; health?: string; statusLine?: string } = {},
): ContainerInfo["status"] {
  const state = rawState.toLowerCase().trim();
  if (details.paused || state === "paused") return "stopped";
  if (details.restarting || state === "restarting" || state === "starting") return "deploying";
  if (state === "dead" || state === "unhealthy" || details.health?.toLowerCase() === "unhealthy" ||
      /\(unhealthy\)/i.test(details.statusLine ?? "")) return "failed";
  if (details.running || state === "running" || state === "healthy") return "running";
  return "stopped";
}

function bindingPriority(ip: string | undefined): number {
  const normalized = ip?.trim().replace(/^\[|\]$/g, "") ?? "";
  if (normalized === "127.0.0.1" || normalized === "::1") return 3;
  if (/^127(?:\.\d{1,3}){3}$/.test(normalized)) return 2;
  if (normalized && normalized !== "0.0.0.0" && normalized !== "::") return 1;
  return 0;
}

/**
 * Normalize Docker's published-port rows into the runtime's durable mapping.
 *
 * Docker can report several host bindings for one container port. Routes must
 * prefer the loopback binding Openship owns instead of depending on daemon
 * array order. Kept here so list and inspect paths cannot drift.
 */
export function dockerPublishedPortInfo(
  ports: readonly DockerPortBinding[],
): Pick<ContainerInfo, "hostPort" | "hostPortByContainerPort"> {
  const selected = new Map<number, { hostPort: number; priority: number }>();
  for (const binding of ports) {
    if ((binding.type || "tcp").toLowerCase() !== "tcp") continue;
    if (
      !Number.isSafeInteger(binding.privatePort) ||
      binding.privatePort < 1 ||
      binding.privatePort > 65_535
    ) {
      continue;
    }
    const hostPort = binding.publicPort;
    if (
      typeof hostPort !== "number" ||
      !Number.isSafeInteger(hostPort) ||
      hostPort < 1 ||
      hostPort > 65_535
    ) {
      continue;
    }
    const priority = bindingPriority(binding.ip);
    const previous = selected.get(binding.privatePort);
    if (!previous || priority > previous.priority) {
      selected.set(binding.privatePort, { hostPort, priority });
    }
  }

  const hostPortByContainerPort = Object.fromEntries(
    [...selected].map(([containerPort, binding]) => [containerPort, binding.hostPort]),
  );
  const hostPort = selected.values().next().value?.hostPort;
  return {
    ...(hostPort !== undefined ? { hostPort } : {}),
    ...(selected.size > 0 ? { hostPortByContainerPort } : {}),
  };
}

/** Convert a one-shot `docker ps -a` row into the standard runtime view. */
export function containerInfoFromDockerSummary(container: DockerContainerSummary): ContainerInfo {
  return {
    containerId: container.id,
    // Retention compares immutable identity, never a mutable image tag.
    ...(container.imageId ? { imageId: container.imageId } : {}),
    status: dockerContainerStatus(container.state, { statusLine: container.status }),
    ...(container.ip ? { ip: container.ip } : {}),
    ...dockerPublishedPortInfo(container.ports),
  };
}
