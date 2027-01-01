import { posix } from "node:path";
import type Dockerode from "dockerode";
import { shellQuote } from "@repo/core";
import { DEFAULT_CONTAINER_LOG_CONFIG } from "../../container-logging";
import { clearRestoreDirectory } from "../common/command-restore";
import { safeDumpCommand, safePipelineFragment, safeRestoreCommand, type DumpCodec } from "../common/dump-pipeline";
import { SQLITE_HELPER_IMAGE, sqliteArchiveCommand } from "../common/sqlite-archive";
import { installVolumeArchive } from "../common/volume-archive";
import type { BackupSource, ReceiveStreamOpts, StreamPathOpts } from "../types";

export const HELPER_IMAGE = "alpine:3";
const INSTALL_ZSTD = "apk add --no-cache zstd >/dev/null";

/** Pass policy patterns as arguments. Both writers share the checked pipeline. */
export function volumeArchiveCommand(
  root: "." | "file",
  exclude: string[] | undefined,
  compression: DumpCodec,
): string[] {
  const prelude = compression === "zstd" ? `${INSTALL_ZSTD} || exit 1` : undefined;
  if (exclude?.length) {
    return [
      ...safeDumpCommand('/tmp/volume-archive "$@"', compression, prelude),
      "volume-backup",
      root,
      ...exclude,
    ];
  }
  return safeDumpCommand(
    `tar -c${compression === "gzip" ? "z" : ""} -C /mnt ${root}`,
    compression === "zstd" ? "zstd" : "none",
    prelude,
  );
}

interface VolumeCapture {
  target: string;
  helper: Dockerode.ContainerCreateOptions & { Image: string };
  volumeOptions?: Dockerode.MountSettings["VolumeOptions"];
  install?: typeof installVolumeArchive;
}

/** Decide what to run before pulling an image or pausing the service. */
export function planVolumeCapture(source: BackupSource, opts: StreamPathOpts = {}): VolumeCapture {
  const compression = opts.compression ?? "zstd";
  if (opts.sqlitePaths !== undefined) {
    if (source.type !== "volume" || opts.quiesce || opts.exclude?.length) {
      throw new Error("Online SQLite capture requires one named volume without pause or exclusions.");
    }
    return {
      target: "/mnt",
      volumeOptions: { NoCopy: true, Labels: {}, DriverConfig: { Name: "", Options: {} } },
      helper: {
        Image: SQLITE_HELPER_IMAGE,
        Cmd: sqliteArchiveCommand(opts.sqlitePaths, compression),
        WorkingDir: "/mnt",
        NetworkDisabled: true,
        HostConfig: {
          NetworkMode: "none",
          CapDrop: ["ALL"],
          CapAdd: ["DAC_OVERRIDE"],
          SecurityOpt: ["no-new-privileges"],
          PidsLimit: 8,
        },
      },
    };
  }

  const file = source.type === "bind" && source.isDirectory === false;
  return {
    target: file ? "/mnt/file" : "/mnt",
    install: opts.exclude?.length ? installVolumeArchive : undefined,
    helper: {
      Image: HELPER_IMAGE,
      Cmd: volumeArchiveCommand(file ? "file" : ".", opts.exclude, compression),
      // Only zstd needs a package installed in Alpine.
      NetworkDisabled: compression !== "zstd",
    },
  };
}

/** The executor verifies the mount after any slow pull. Both readers stream over attach. */
export function captureContainer(plan: VolumeCapture, mount: Dockerode.MountSettings): Dockerode.ContainerCreateOptions {
  return {
    ...plan.helper,
    HostConfig: {
      ...plan.helper.HostConfig,
      Mounts: [plan.volumeOptions ? { ...mount, VolumeOptions: plan.volumeOptions } : mount],
      // Wait for exit and drain the stream before cleanup. Logging would duplicate the archive on disk.
      AutoRemove: false,
      LogConfig: { Type: "none", Config: {} },
    },
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
  };
}

// Both local replacements and streamed restores stage on the Docker daemon.
// Read through a pipe so tar cannot seek past truncated contents. Drain trailing
// padding and check both commands, even when tar accepts a partial read.
const VALIDATE_STAGED_ARCHIVE = [
  "test -s /restore/archive.tar",
  safePipelineFragment(
    "cat /restore/archive.tar",
    "tar -tf - >/dev/null && cat >/dev/null",
    { left: "the staged archive read", right: "archive validation" },
  ),
].join("\n");

function extractStagedArchive(clearTarget: boolean): string {
  return [
    ...(clearTarget ? [clearRestoreDirectory("/mnt")] : []),
    "tar -xf /restore/archive.tar -C /mnt",
  ].join("\n");
}

export function planVolumeRestore(source: BackupSource, opts: ReceiveStreamOpts = {}) {
  const requiresExclusiveVolume = opts.recordedVolume?.sqlitePaths !== undefined;
  if (requiresExclusiveVolume && (source.type !== "volume" || !opts.clearTarget || !opts.beforeReplace || opts.sourceIsFile)) {
    throw new Error("SQLite snapshots must replace an entire named volume after validation.");
  }
  const file = opts.sourceIsFile ?? (source.type === "bind" && source.isDirectory === false);
  if (file && source.type !== "bind") {
    throw new Error("A file archive requires a bind-file destination");
  }
  return {
    requiresExclusiveVolume,
    staging: stageArchive(opts.compression ?? "zstd"),
    prepareFile: file ? prepareBindFile(source.source) : undefined,
    // Only the final helper extracts the archive. The staged volume is inherited read-only.
    apply(stagingId: string): Dockerode.ContainerCreateOptions {
      return {
        Image: HELPER_IMAGE,
        NetworkDisabled: true,
        HostConfig: {
          Binds: [`${source.source}:/mnt${file ? "/file" : ""}`],
          VolumesFrom: [`${stagingId}:ro`],
          AutoRemove: false,
        },
        Cmd: ["sh", "-ec", extractStagedArchive(opts.clearTarget === true && !file)],
      };
    },
  };
}

// Docker otherwise creates a missing bind source as a directory.
function prepareBindFile(path: string): Dockerode.ContainerCreateOptions {
  return {
    Image: HELPER_IMAGE,
    NetworkDisabled: true,
    HostConfig: { Binds: [`${posix.dirname(path)}:/destination`], AutoRemove: false },
    Cmd: [
      "sh",
      "-ec",
      `path=${shellQuote(`/destination/${posix.basename(path)}`)}; [ ! -d "$path" ]; if [ ! -e "$path" ]; then touch "$path"; fi`,
    ],
  };
}

function stageArchive(compression: DumpCodec): Dockerode.ContainerCreateOptions {
  const prelude = [
    compression === "zstd" ? `${INSTALL_ZSTD} 2>&1 || true` : null,
    compression === "zstd"
      ? 'command -v zstd >/dev/null 2>&1 || { echo "openship: zstd is not available in the ' +
        "restore helper and could not be installed (the host may have no egress). " +
        'Refusing to clear the target: nothing was written and your data is untouched." >&2; ' +
        "exit 90; }"
      : null,
    compression === "gzip"
      ? 'command -v gzip >/dev/null 2>&1 || { echo "openship: gzip is not available in the ' +
        'restore helper. Refusing to clear the target; your data is untouched." >&2; exit 90; }'
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    Image: HELPER_IMAGE,
    Cmd: [
      "sh",
      "-ec",
      [
        prelude,
        "cat > /restore/archive.input",
        "printf 'openship-restore-bytes: '; wc -c < /restore/archive.input",
        compression === "none"
          ? "mv /restore/archive.input /restore/archive.tar"
          : `( ${safeRestoreCommand(compression, "cat > /restore/archive.tar")[2]} ) < /restore/archive.input`,
        "rm -f /restore/archive.input",
        VALIDATE_STAGED_ARCHIVE,
      ].join("\n"),
    ],
    Volumes: { "/restore": {} },
    HostConfig: {
      AutoRemove: false,
      // The receipt must remain readable even when the daemon disables logs.
      LogConfig: DEFAULT_CONTAINER_LOG_CONFIG,
    },
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    OpenStdin: true,
    StdinOnce: true,
    Tty: false,
    NetworkDisabled: compression !== "zstd",
  };
}

export function localCopyContainer(
  mount: Dockerode.MountSettings,
  destination: string,
  clearTarget: boolean,
): Dockerode.ContainerCreateOptions {
  // Only replacement copies need scratch space. withHelper reaps the
  // anonymous volume on both success and failure.
  const copy = clearTarget
    ? [
        "tar -C /from -cf /restore/archive.tar .",
        VALIDATE_STAGED_ARCHIVE,
        extractStagedArchive(true),
      ].join("\n")
    : safePipelineFragment("tar -C /from -cf - .", "tar -C /mnt -xf -", {
        left: "volume read",
        right: "volume extraction",
      });
  return {
    Image: HELPER_IMAGE,
    Cmd: ["sh", "-ec", `${copy}\ndu -sk /mnt | cut -f1`],
    ...(clearTarget ? { Volumes: { "/restore": {} } } : {}),
    HostConfig: {
      Mounts: [mount],
      Binds: [`${destination}:/mnt`],
    },
    Tty: true, // merged raw stdout so the trailing `du` number reads cleanly
    NetworkDisabled: true,
  };
}
