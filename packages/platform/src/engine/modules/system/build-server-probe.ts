import { createHash } from "node:crypto";
import {
  createExecutor,
  dockerArchitecture,
  HOST_STATE_DIR,
  EDGE_HOST_STATE_DIR,
  MAIL_HOST_STATE_DIR,
  resolveBuildKitImage,
  type CommandExecutor,
} from "@repo/adapters";
import { isProtectedBuildKitConfig, shellQuote } from "@repo/core";
import type { BuildServerStatus } from "@repo/contracts";
import { buildSshConfig, type SshSettingsInput } from "../../lib/ssh-manager";

function measurement(value: string | undefined, unit = 1) {
  const n = Number(value) * unit;
  return value && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function inspectDocker(
  executor: CommandExecutor,
  status: BuildServerStatus,
  checkIdle: boolean,
) {
  const run = (command: string) => executor.exec(command, { timeout: 8000 });
  const raw = await run("docker info --format '{{json .}}'");
  const info = JSON.parse(raw);
  const socket = await run("docker --host unix:///var/run/docker.sock info --format '{{.ID}}'");
  if (
    typeof info.ID !== "string" ||
    !/^[a-z0-9:-]{12,128}$/i.test(info.ID) ||
    socket.trim() !== info.ID
  )
    return false;
  status.daemonId = info.ID;
  status.docker = true;
  status.os = ["linux", "windows"].includes(info.OSType) ? info.OSType : null;
  status.architecture = dockerArchitecture(info.Architecture) ?? null;
  status.cpus = measurement(info.NCPU);
  status.reason = "unknown";
  const resources = await run(`awk '/^MemAvailable:/ {free=$2} END {print free}' /proc/meminfo
root=$(docker info --format '{{.DockerRootDir}}') && df -Pk "$root" | awk 'NR==2 {print $4}'`);
  const [memory, disk] = resources.trimEnd().split(/\r?\n/);
  status.freeMemoryBytes = measurement(memory, 1024);
  status.freeDiskBytes = measurement(disk, 1024);
  if (status.os !== "linux" || !status.architecture) {
    status.buildKit = false;
    status.reason = "platform";
    return false;
  }
  if (checkIdle) {
    if (info.Containers !== 0 || info.Swarm?.LocalNodeState !== "inactive") return false;
    const idle = await run(`set -e
[ "$(uname -s)" = Linux ]
containers=$(docker ps -aq)
[ -z "$containers" ]
volumes=$(docker volume ls -q)
[ -z "$volumes" ]
check='for path in ${HOST_STATE_DIR}/mail-state.json ${EDGE_HOST_STATE_DIR} ${MAIL_HOST_STATE_DIR} /etc/openresty /etc/rancher/k3s; do [ ! -e "$path" ] || exit 1; done'
if [ "$(id -u)" = 0 ]; then sh -c "$check"; else sudo -n sh -c "$check"; fi
echo idle`);
    if (idle.trim() !== "idle") return false;
  }
  const buildx = await run("docker buildx version >/dev/null 2>&1 && echo yes || echo no");
  if (buildx.trim() === "no") {
    status.buildKit = false;
    status.reason = "buildx";
  } else if (buildx.trim() === "yes") {
    if (status.driver === "docker") {
      const native = await run("docker buildx inspect default");
      if (
        /^Driver:\s+docker\s*$/m.test(native) &&
        /^Status:\s+running\s*$/m.test(native) &&
        /^BuildKit version:\s+v?\d/m.test(native)
      ) {
        status.buildKit = true;
        status.reason = null;
      }
    } else {
      const elevated = await run(
        'if [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null; then echo yes; else echo no; fi',
      );
      if (!Array.isArray(info.SecurityOptions)) return false;
      if (
        info.SecurityOptions.some((option: string) => /rootless/i.test(option)) ||
        elevated.trim() !== "yes"
      ) {
        status.buildKit = false;
        status.reason = "privileges";
      } else {
        // Inspection must never trigger worker image delivery or bootstrap.
        status.reason = "worker";
        const image = await run(`if config=$(docker image inspect --format '{{json .Config}}' ${shellQuote(resolveBuildKitImage())} 2>&1); then
  printf '%s' "$config"
else
  case "$config" in *"No such image:"*|*"No such object:"*) echo missing ;; *) exit 1 ;; esac
fi`);
        // The first build delivers the worker. Only an absent image can defer verification.
        status.buildKit = image.trim() === "missing" ? null : isProtectedBuildKitConfig(JSON.parse(image));
        if (status.buildKit !== false) status.reason = null;
      }
    }
  }
  return checkIdle;
}

/** Fresh pinned SSH only. Never expose daemon configuration, command output or transport errors. */
export async function inspectBuildServer(
  input: SshSettingsInput & { sshHostKey: string },
  checkIdle = false,
) {
  const key = input.sshHostKey;
  const status: BuildServerStatus = {
    online: false,
    docker: null,
    buildKit: null,
    os: null,
    architecture: null,
    daemonId: null,
    fingerprint: key.startsWith("SHA256:")
      ? key
      : "SHA256:" +
        createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, ""),
    driver: process.env.OPENSHIP_DOCKER_BUILD_DRIVER === "docker" ? "docker" : "docker-container",
    cpus: null,
    freeMemoryBytes: null,
    freeDiskBytes: null,
    reason: "ssh",
  };
  let executor: CommandExecutor | undefined;
  try {
    const config = await buildSshConfig({ ...input, purpose: "build_only" });
    if (!config) return { status, idle: false };
    executor = createExecutor(config);
    await executor.exec("true", { timeout: 8000 });
    status.online = true;
    status.reason = "docker";
    const idle = await inspectDocker(executor, status, checkIdle);
    return { status, idle };
  } catch {
    return { status, idle: false };
  } finally {
    await executor?.dispose();
  }
}
