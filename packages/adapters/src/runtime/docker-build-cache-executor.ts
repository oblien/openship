import { posix } from "node:path";
import { AppError } from "@repo/core";
import type { CommandExecutor } from "../types";
import { privilegedExecutor } from "../system/privilege";
import { buildCacheFilesystem, dockerBuildStorageCommand, type BuildCacheFilesystem } from "./docker-build-cache";
import { sq } from "./build-pipeline";

// Used before worker bootstrap, including when the release's worker image is not local yet.
const CACHE_PROBE_IMAGE = "docker.io/library/busybox:1.37.0-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478";

type NonRecursiveBind = "bind-recursive=disabled" | "bind-nonrecursive";

function daemonFilesystemRead(
  path: string,
  command: string,
  bindOption: NonRecursiveBind,
  readPastPermissions: boolean,
): string {
  // --mount does not create missing paths. Quote the source as one CSV field,
  // and do not expose submounts, networking or a writable daemon path.
  const mount = `type=bind,"source=${path.replaceAll('"', '""')}",target=/storage,readonly,${bindOption}`;
  return `docker run --rm --network none --read-only --cap-drop ALL${readPastPermissions ? " --cap-add DAC_READ_SEARCH" : ""} --security-opt no-new-privileges --mount ${sq(mount)} ${sq(CACHE_PROBE_IMAGE)} sh -c ${sq(command)}`;
}

/** Elevate host-local cache I/O only. On macOS, use the login's Docker context
 * for VM-side reads; last-use stamps still live on the SSH host. */
export async function protectedBuildCacheHostExecutor(
  executor: CommandExecutor,
): Promise<BuildCacheFilesystem> {
  const grant = await privilegedExecutor(executor, "Managing remote Docker build cache", {
    onRefusedHost: "proceed",
  });
  if (!grant.supported || grant.value.elevation === "none")
    throw new AppError(
      "Remote build cache requires root or passwordless sudo on the server. " +
        (grant.supported ? "This login cannot access Docker's host storage." : grant.reason),
      503,
      "BUILD_METADATA_PROTECTION_UNAVAILABLE",
    );
  const { executor: host, elevation, profile } = grant.value;
  const filesystem = buildCacheFilesystem(host);
  const vmBacked = profile.os === "darwin";
  if (!vmBacked && elevation === "root") return filesystem;

  let bindOption: Promise<NonRecursiveBind> | undefined;
  const readFromDaemon = async (
    path: string,
    command: string,
    options: Parameters<CommandExecutor["exec"]>[1],
    readPastPermissions = false,
  ) => {
    // The SSH host's CLI parses --mount. Its version can differ from the daemon's.
    bindOption ??= executor.exec("docker --version", options).then((output) => {
      const major = output.match(/\bDocker version (\d+)\./i)?.[1];
      // Docker 25 added the new spelling. Docker 29 removed the old one.
      return major && Number(major) < 25 ? "bind-nonrecursive" : "bind-recursive=disabled";
    });
    return executor.exec(daemonFilesystemRead(path, command, await bindOption, readPastPermissions), options);
  };

  filesystem.readStorage = async (options) => {
    // Resolve through the login's client: sudo may select another context.
    const root = (await executor.exec("docker info --format '{{.DockerRootDir}}'", options)).trim();
    if (!posix.isAbsolute(root) || /[\r\n\0]/.test(root))
      throw new AppError("Docker returned an invalid host storage path", 503, "BUILD_STORAGE_UNKNOWN");
    return vmBacked
      ? readFromDaemon(root, dockerBuildStorageCommand("/storage"), options)
      : host.exec(dockerBuildStorageCommand(root), options);
  };
  if (vmBacked) {
    filesystem.measureVolume = (path, timeout) =>
      readFromDaemon(path, "du -sk -- /storage", { timeout }, true);
    filesystem.readMtime = (path) =>
      host.exec(`if [ -f ${sq(path)} ]; then stat -f %m ${sq(path)}; fi`);
  }
  return filesystem;
}
