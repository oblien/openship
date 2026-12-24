/**
 * Docker runtime - manages containers via the Docker Engine API (dockerode).
 *
 * Supports three connection modes:
 *   - Local socket (default, zero config)
 *   - Remote via SSH tunnel (ssh2 streamlocal forwarding to Docker socket)
 *   - Remote via TCP + mutual TLS
 *
 * This is ONLY the runtime. Routing (Nginx) and SSL (certbot) are separate
 * infrastructure providers - see `infra/`.
 *
 * Build strategy:
 *   Builds from a staged source context sent to the Docker daemon. If the
 *   repository already provides a Dockerfile, that becomes the source of
 *   truth. Otherwise Openship generates a minimal builder Dockerfile.
 *   Deploy creates a container from the resulting image.
 *
 * SECURITY MODEL:
 *   - SSH: uses the same configured credentials as the standard SSH executor
 *     (password, private key, or SSH agent).
 *   - SSH keys should be encrypted at rest and decrypted in memory only.
 *   - Host fingerprints can be pinned via `hostVerifier` (TOFU or strict).
 *   - TCP: mutual TLS (client cert + CA) - no plaintext TCP.
 */

// `tar-fs` ships no types and `@types/tar-fs` isn't vendored; this reference
// pulls in our local ambient declaration so tsc sees it whether the adapters
// package compiles itself (its `src/**` glob) OR a consumer (the API) reaches
// this file only through import resolution and never scans our src for stray
// `.d.ts` files (#448).
/// <reference path="./tar-fs.d.ts" />
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { currentManagedCommandTracking } from "./cloud/command-tracking";
import { containerStopGraceSeconds, gracefulStopBeforeRemoval, removeDockerContainer } from "./docker-container-removal";
export { gracefulStopBeforeRemoval } from "./docker-container-removal";
import Dockerode from "dockerode";
import { buildSecretValues } from "./build-log-redactor";
import { dockerBuildSecrets, withDockerBuildSecrets } from "./docker-build-secrets";
import { buildDockerImage } from "./docker-buildkit-session";
import { matchingRegistryDigest, prepareDockerImage, type DockerImagePreparationOptions } from "./docker-image-preparation";
import * as tarFs from "tar-fs";
import { randomUUID } from "node:crypto";
import { projectBuildKitWorker, removeProjectBuildKitWorker } from "./docker-buildkit-worker";
import { readSoftwareCache } from "./docker-software-cache";
import { pinDockerfileBaseImages, shouldPinDockerfileBaseImages } from "./docker-base-images";
import type { BaseImageReceipt } from "@repo/core";
import {
  DEFAULT_BUILD_CACHE_KEEP_BYTES, buildCacheFilesystem, parseBuildStorage,
  assertBuildStorage, buildKitCacheConfig, BUILD_STORAGE_GC_FREE_FRACTION,
  ensureProjectBuildCache, pruneManagedBuildCaches, touchProjectBuildCache,
  type BuildCacheFilesystem, type BuildStorage,
} from "./docker-build-cache";
import { AppError, canonicalRegistryDigest, assertLocalHostExecutionAllowed, withKeyedMutex, parseVolumeMount, formatVolumeMount, mapConcurrent } from "@repo/core";
import { readServerStats } from "../system/server-stats";
import { CUTOVER_SHARED_VOLUMES_ENV, decideCutover, newcomerName, parseSharedVolumeOptIn } from "./cutover";
import { dockerServiceCutover, type DockerServiceCutover } from "./docker-service-cutover";
import { generatedBuildIgnore } from "./docker-recipes/cache";
import { createGzip } from "node:zlib";
import { recordComponentImage } from "../system/component-image-retention";
import { prepareProtectedBuildKitImage, requireProtectedBuildHost, PROTECTED_BUILDKIT_DRIVER_OPTIONS } from "./docker-buildkit-image";
import { protectedBuildCacheHostExecutor } from "./docker-build-cache-executor";
import { StringDecoder } from "node:string_decoder";

import type {
  BuildConfig,
  ImageArtifactConfig,
  CommandExecutor,
  DeployConfig,
  BuildResult,
  DeploymentResult,
  LogEntry,
  LogCallback,
  RuntimeLogStreamOptions,
  ContainerInfo,
  ContainerStatus,
  ResourceUsage,
  ResourceConfig,
  ShellOptions,
  ShellSession,
  ProvisionLock,
} from "../types";
import type { PortProbeExecutor } from "../system/port-listen";
import { addAbortSignal, PassThrough, Writable, type Readable } from "node:stream";
import { relative, sep } from "node:path";
import { resolveDockerBuildArgs } from "./docker-build-args";
import { imageStartCommand, nodeOutputOptions } from "./node-output";
import { dockerContainerStatus, dockerPublishedPortInfo, stabilitySampleFromDockerInspect } from "./docker-container-info";
import { applyDockerEnvironment, type DockerEnvironmentOptions } from "./docker-environment";
import {
  DockerReplicas, isDockerReplicaRef, dockerReplicaRef, replicaGroupIdentity,
  replicaInventoryStatus, replicaMembersByGroup, replicaContainerName, REPLICA_IMAGE_LABEL,
  replicaLabels, REPLICA_GROUP_LABEL, REPLICA_INDEX_LABEL,
} from "./docker-replicas";
import { DEFAULT_CONTAINER_LOG_CONFIG } from "../container-logging";
import { demuxDockerStream } from "./docker-demux";
import { releaseCommandDeadline } from "./release-command-deadline";

/**
 * Detect "not found" errors from the Docker SDK (dockerode). The daemon
 * returns HTTP 404 for missing containers/images/volumes/networks. Used to make
 * destroy / removeImage idempotent across partial-cleanup retries, and to
 * distinguish ABSENT (drift / idempotent success) from UNREACHABLE. Shared
 * implementation lives in system/errors so the reconcile/cleanup paths key off
 * the same rule.
 */
const isDockerNotFoundError = isRuntimeNotFoundError;

/**
 * Is this image tag one WE built, and therefore ours to delete?
 *
 * Only `openship/…` tags are (see `imageTag`), and every build mints a globally
 * unique one (`openship/<slug>:<session>`), so exactly one deployment row ever
 * owns a given tag. Anything else is either pulled from a registry
 * (`postgres:17`) or adopted by a docker-migration import — and those two are
 * precisely the tags that must NOT be deleted by row:
 *
 *   - a migration import reuses ONE mutable, registry-less tag across every
 *     sibling service, so untagging it for one row strands the others with a
 *     tag that no longer resolves and cannot be re-pulled;
 *   - a registry tag is shared with anything else on the box using it, and
 *     deleting it buys nothing (it re-pulls).
 *
 * This mirrors the safety model `image-gc` already documents — it only ever
 * considers images carrying the `openship.project` label, which `labels()`
 * stamps on final build images and never on pulled/adopted ones. Structural, so
 * it needs no daemon round-trip: the caller's keep-set answers "does another
 * RETAINED release need this tag", and this answers "is it even ours".
 */
export function ownsBuiltImage(imageRef: string): boolean {
  // `imageTag()` always uses the reserved local namespace AND a generated
  // build-session tag. Prefix-only matching would misclassify a legitimate
  // Docker Hub image such as `openship/agent:v1` as ours and allow cleanup to
  // untag registry content that this deployment never built.
  return /^openship\/[a-z0-9][a-z0-9._-]*:bld_[A-Za-z0-9_-]+$/.test(imageRef);
}

/**
 * Is this reference pinned to one immutable registry digest (`repo@sha256:…`)?
 *
 * A release can re-pull this exact content. The caller checks retention and
 * collectUnusedRegistryDigest checks daemon aliases and containers before removal.
 *
 * A bare image id (`sha256:…`) deliberately does not qualify: it is not
 * re-pullable and may be an operator's locally built image that no registry
 * can restore.
 */
export function isPinnedImageDigest(imageRef: string): boolean {
  return canonicalRegistryDigest(imageRef) !== undefined;
}

/** Clamp a terminal window dimension to a sane min/max with default. */
function clampShellWindow(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.isFinite(value) ? Number(value) : fallback;
  if (n < min) return min;
  if (n > max) return max;
  return Math.floor(n);
}
import type { Feature, SystemLog } from "../system/types";
import { isRuntimeNotFoundError } from "../system/errors";
import { OPENSHIP_LABEL } from "../system/port-owner";
import { dirOf, ensureOwnedDir } from "../system/elevated-executor";
import { dockerConfigJsonFor, registryForImage, resolveDockerAuth } from "./docker-auth";
import { pullWithAnonymousFallback, registryAccessError } from "./registry-pull";

import type {
  RuntimeAdapter,
  RuntimeCapability,
  ReleaseCommandOptions,
  MultiServiceGroupHandle,
  MultiServiceDeployConfig,
  MultiServiceDeployResult,
  MultiServiceRuntimeAdapter,
  DeploymentRef,
  DockerContainerSummary,
  DockerContainerDetail,
  DockerMount,
  DockerPortBinding,
  DockerVolumeInfo,
  DockerNetworkInfo,
  ContainerLifecycleEvent,
} from "./types";
import {
  BuildCancelledError,
  BuildLogger,
  killProcessesUnderDir,
  parseLogLevel,
  sq,
  assembleGitClone,
  gitShellCommand,
} from "./build-pipeline";
import { materializeGitSsh, shellGitSshWriter, type GitSshMaterial } from "./git-ssh-material";
import { isArtifactPathRef, removeManagedArtifact } from "./managed-artifact";
import { githubTarballUrl, downloadTarballOnRemote } from "./source-tarball";
import { exactCommitFetchArgs, GIT_SUBMODULE_UPDATE_ARGS } from "./git-clone";
import { scopeVolumeBinds, isHostPathSource } from "./volume-namespace";
import { resolveImageVolumeBinds } from "./docker-image-volumes";
import {
  createDockerBuildContext,
  missingContextDockerfileMessage,
  prepareSourceTree,
  resolveServiceDockerfile,
} from "./docker-build-context";
import { BuildKitTraceDecoder } from "./docker-buildkit-trace";
import {
  startExecStream,
  daemonConnectionFrom,
  installDockerodeBuildKitSessionWorkaround,
  setDockerodeRawStreamFactory,
} from "./docker-exec-stream";
import { resolveComposeCmd, resolveComposeEntrypoint } from "./compose-cmd";
import {
  dockerBuildContextDirectory,
  normalizeDockerRelativePath,
  resolveContextDockerfileCandidates,
  resolveDockerfileCandidates,
} from "./docker-paths";
import type { ContainerStabilitySample } from "./stability";
import {
  builderContextRoot,
  generateDockerfile,
  isExcludedDocRootEntry,
  staticBuilderOutputPath,
} from "./docker-build-plan";
import { transferLocalDirectory } from "./transfer";
import { splitRuntimeEnv, droppedRuntimeEnvMessage } from "./runtime-env";
import {
  ownsNetworkEndpoint,
  parseComposeDurationNs,
  parseContainerHosts,
  safeErrorMessage,
  withTimeout,
  SYSTEM,
  type ComposeAdvanced,
  normalizeComposeGpuRequests,
  ValidationError,
  validateComposeGpuConfig,
  parseComposeShmSize,
  type ComposeGpuConfig,
  type ComposeHealthcheck,
  type StackRole,
} from "@repo/core";
import {
  dockerResourceLimits,
  dockerBuildResourceLimits,
  describeResourceLimits,
  inspectResourceLimits,
  validateSwapDisabled,
} from "./resource-limits";
import {
  type DockerConnectionOptions as DockerTransportOptions,
  type DockerTransport,
  resolveDockerTransport,
} from "./docker-transport";
import {
  chooseDockerBuildFailureHint,
  dockerBuildExitMessage,
  dockerBuildIdleTimeoutError,
  extractDockerBuildFailureHint,
  getDockerBuildIdleTimeoutMs,
  startDockerBuildIdleMonitor,
  type DockerBuildDiagnosticContext,
} from "./docker-build-diagnostics";
import {
  LegacyBuildContainerTracker,
  type LegacyBuildContainerTermination,
} from "./docker-build-container-tracker";

// ─── Connection config ───────────────────────────────────────────────────────
export type DockerConnectionOptions = DockerTransportOptions & {
  /** Durable ownership protects a pending bootstrap before its container exists. */
  buildCacheProtection?: () => Promise<{ projectIds: readonly string[]; all: boolean }>;
  /** Optional immutable public OCI image attachment supplied by the host provider.
   * Trusted connection configuration only; never inferred from project inputs. */
  softwareCacheRoot?: string;
  /**
   * The server's configured managed build-cache budget in bytes; null = automatic. Read before each
   * collection so a changed setting applies to the next build without reconnecting.
   */
  buildCacheBudgetBytes?: () => Promise<number | null>;
  /** Operator-owned connection policy. Never accepted from repository/build input.
   * Native Docker builds trust every build author with this connected host.
   * Managed Cloud connections must retain the protected worker. */
  nativeBuilds?: boolean;
};

/**
 * Docker Engine build-cache prune options. These intentionally mirror the
 * small, stable subset of POST /build/prune that OpenShip needs instead of
 * dockerode's PruneBuilderOptions: dockerode 4.0.9 accepts an options object but
 * drops every pruning option before making the request.
 */
export interface BuildCachePruneOptions {
  /** Include reusable (not only dangling) cache records. Active builds remain protected by Docker. */
  all?: boolean;
  /** Retained unused-cache budget. Omit for a full prune of eligible idle state. */
  keepStorageBytes?: number;
  /**
   * Automatic retention: managed project caches keep up to the host's disk-relative budget
   * (`buildCacheKeepBytes`); `keepStorageBytes` then applies only to native Docker Engine cache.
   */
  automaticRetention?: boolean;
  /** Native Docker-only filters, for example `{ until: ["24h"] }`. Rejected on managed Cloud. */
  filters?: Record<string, string[]>;
  abortSignal?: AbortSignal;
}

export interface BuildCachePruneResult {
  cachesDeleted: string[];
  spaceReclaimed: number;
}

interface DockerSystemManager {
  ensureFeature(feature: Feature, onLog?: (log: SystemLog) => void): Promise<void>;
}

// ─── Shared Docker helpers ───────────────────────────────────────────────────

const RESTART_POLICIES: Record<string, { Name: string; MaximumRetryCount: number }> = {
  always: { Name: "always", MaximumRetryCount: 0 },
  "on-failure": { Name: "on-failure", MaximumRetryCount: 5 },
  "unless-stopped": { Name: "unless-stopped", MaximumRetryCount: 0 },
  no: { Name: "no", MaximumRetryCount: 0 },
};

interface DockerodeBuildStreamOptions {
  trace?: BuildKitTraceDecoder;
  diagnosticContext?: DockerBuildDiagnosticContext;
  abortBuild?: (reason?: unknown) => void;
  cancelSignal?: AbortSignal;
  /** Present only for the classic builder, whose RUN container id appears in the stream. */
  legacyBuilder?: { expectedMemoryBytes?: number; ownershipHost: string };
}

const BUILD_CONTAINER_CLEANUP_TIMEOUT_MS = 5_000;
const BUILD_CONTAINER_IDENTIFICATION_GRACE_MS = 500;

function newBuildOwnershipHost(): string {
  // ExtraHosts is transient container configuration: it neither persists in
  // the image nor changes classic-builder cache keys. The random hostname is a
  // proof that an intermediate container belongs to this exact build request.
  return `openship-build-${randomUUID()}.invalid`;
}

async function boundedBuildContainerCleanup(
  cleanup: Promise<LegacyBuildContainerTermination>,
): Promise<LegacyBuildContainerTermination | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Handle a late rejection even if the deadline wins the race.
  const guarded = cleanup.catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return null; });
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), BUILD_CONTAINER_CLEANUP_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([guarded, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopTrackedBuildContainer(
  tracker: LegacyBuildContainerTracker | null,
  log: BuildLogger,
  reason: "timed-out" | "interrupted",
): Promise<void> {
  if (!tracker) return;
  tracker.flush();
  const cleanup = await boundedBuildContainerCleanup(tracker.terminateActive());
  if (cleanup?.status === "killed") {
    log.log(`Stopped ${reason} Docker build container ${cleanup.id.slice(0, 12)}.`);
  } else if (cleanup?.status === "unverified") {
    log.log(
      `${reason === "timed-out" ? "Timed-out" : "Interrupted"} build container ${cleanup.id.slice(0, 12)} did not match this build's verified step; it was left untouched.`,
      "warn",
    );
  } else if (cleanup === null) {
    log.log(
      `${reason === "timed-out" ? "Timed-out" : "Interrupted"} Docker build cleanup could not be confirmed within 5 seconds; Docker may still be releasing the build container.`,
      "warn",
    );
  }
}

/**
 * Build recovery and cleanup may resolve a different DockerRuntime instance
 * from the one that started the build. Build session ids are globally unique,
 * so a process-wide registry lets cancellation reach the owning controller
 * across adapter instances. Remote cleanup still uses the selected transport.
 */
const activeDockerBuilds = new Map<string, AbortController>();
const pendingDockerBuildCancellations = new Map<string, ReturnType<typeof setTimeout>>();

/** How long a cancel that landed before its build waits for that build to start. */
const PENDING_CANCEL_TTL_MS = 10 * 60 * 1000;

/**
 * Cancelling `<parent>` also cancels every `<parent>-<serviceId>` sub-build: a
 * compose deploy builds one image per service under that derived id, while the
 * cancel endpoint only ever knows the parent build-session id.
 */
function cancelCovers(cancelledId: string, sessionId: string): boolean {
  return sessionId === cancelledId || sessionId.startsWith(`${cancelledId}-`);
}

/**
 * Remember a cancel whose build hasn't registered yet, so the build exits instead
 * of starting work.
 *
 * Entries EXPIRE rather than being consumed on first match: one compose cancel has
 * to reach every per-service build that hasn't started, so no single build can own
 * the entry. Nothing else would ever evict it — a build session id is single-use,
 * so a surviving entry can't cancel an unrelated build, but the map would grow for
 * the life of the process.
 */
function recordPendingCancellation(sessionId: string): void {
  clearTimeout(pendingDockerBuildCancellations.get(sessionId));
  const timer = setTimeout(
    () => pendingDockerBuildCancellations.delete(sessionId),
    PENDING_CANCEL_TTL_MS,
  );
  // Never let a pending cancel hold the process open.
  (timer as { unref?: () => void }).unref?.();
  pendingDockerBuildCancellations.set(sessionId, timer);
}

/** Register a build as active; the controller comes pre-aborted if a cancel beat it here. */
function registerDockerBuild(sessionId: string): AbortController {
  const abort = new AbortController();
  for (const cancelledId of pendingDockerBuildCancellations.keys()) {
    if (cancelCovers(cancelledId, sessionId)) {
      abort.abort();
      break;
    }
  }
  activeDockerBuilds.set(sessionId, abort);
  return abort;
}

/** Deregister, but only if this build still owns the slot (never evict a newer one). */
function releaseDockerBuild(sessionId: string, abort: AbortController): void {
  if (activeDockerBuilds.get(sessionId) === abort) activeDockerBuilds.delete(sessionId);
}

/** Last-resort cap for a one-shot in-container exec. Every caller passes its own
 *  (5s probe / 15s prepare step); this only guards a stream that connects and
 *  then never ends, which would otherwise hang a deploy forever. */
const DEFAULT_IN_CONTAINER_EXEC_TIMEOUT_MS = 120_000;

/** Exit status of a process killed by SIGTERM — what the watchdog below produces. */
const SIGTERM_EXIT_CODE = 143;

/**
 * Watchdog wrapper so the CONTAINER enforces the deadline, not just our end of
 * the socket.
 *
 * There is no Docker API to kill a running exec (moby#9098): destroying the local
 * stream leaves the process running inside the container, so a prepare step that
 * retries 5× used to leave 5 live `sh` processes behind. Here the wrapper shell
 * arms a `sleep`+`kill` against its own child and reports the child's status, so
 * a timeout ends the remote process too.
 *
 * Three details are load-bearing:
 *  - the command is a POSITIONAL ARGUMENT (`$1`), never spliced into this script,
 *    so `sh -c <command>` semantics stay byte-identical to the unwrapped call and
 *    there is no new quoting surface;
 *  - the watchdog's fds go to /dev/null. A backgrounded `sleep` holding a copy of
 *    the exec's stdout pipe keeps that pipe from reaching EOF, which would make
 *    every fast command block for the whole timeout instead of returning at once;
 *  - `setsid` gives the command its own PROCESS GROUP so the deadline can signal
 *    the whole tree. `$!` only ever names the intermediate `sh`, and TERMing that
 *    alone reparents the actual command to PID 1 — still running, still holding
 *    the exec's stdout, which is the exact orphan this wrapper exists to prevent.
 *    Alpine's busybox `ash` hid the bug by exec-optimizing the inner shell away;
 *    on any Debian/Ubuntu-based image (dash AND bash 5) it leaked every time.
 *    `set -m` is not an alternative: dash and busybox refuse monitor mode with
 *    "can't access tty", and bash makes it work but prints job-status noise onto
 *    the command's stderr.
 *
 * Only a successful timer wait can trigger a timeout. If `sleep` is missing,
 * the command still runs. Probe `setsid` so images without it retain the
 * single-child timeout behavior.
 */
const IN_CONTAINER_EXEC_WATCHDOG = [
  "if command -v setsid >/dev/null 2>&1; then",
  '  setsid sh -c "$1" &',
  "  __osc=$!",
  // New session ⇒ pgid == pid, so the negative pid addresses the whole tree.
  "  __ost=-$__osc",
  "else",
  '  sh -c "$1" &',
  "  __osc=$!",
  // No group of its own here: a negative pid would hit OUR group, i.e. this
  // wrapper and the exec itself.
  "  __ost=$__osc",
  "fi",
  "{",
  "  __oss=; __os_cancelled=0",
  // Record early cancellation so a signal before sleep's PID assignment is safe.
  // Only the owned timer gets KILL: rapid cancellation with TERM is unreliable on
  // BusyBox, leaving wait blocked until the deadline after the command has exited.
  '  trap \'__os_cancelled=1; if [ -n "$__oss" ]; then kill -KILL "$__oss" 2>/dev/null; fi\' TERM',
  '  sleep "$2" &',
  "  __oss=$!",
  '  if [ "$__os_cancelled" = 1 ]; then kill -KILL "$__oss" 2>/dev/null; fi',
  '  if wait "$__oss" 2>/dev/null; then',
  '    if [ "$__os_cancelled" = 0 ]; then kill -TERM "$__ost" 2>/dev/null || kill -TERM "$__osc" 2>/dev/null; fi',
  "  fi",
  // A signal can interrupt wait before sleep exits; reap it before this shell exits.
  '  wait "$__oss" 2>/dev/null',
  "} >/dev/null 2>&1 &",
  "__osw=$!",
  "wait $__osc 2>/dev/null",
  "__osr=$?",
  "kill -TERM $__osw 2>/dev/null",
  // Reap the terminated watchdog before exiting. PostgreSQL as PID 1 adopts
  // an unreaped child and treats its SIGTERM exit as a crashed server process.
  "wait $__osw 2>/dev/null",
  "exit $__osr",
].join("\n");

/** argv for a one-shot in-container exec that kills itself after `timeoutMs`. */
export function buildInContainerExecCmd(command: string, timeoutMs: number): string[] {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return ["sh", "-c", IN_CONTAINER_EXEC_WATCHDOG, "openship-exec", command, String(seconds)];
}

/** Just the `inspect()` surface the exit-code poll needs, so both a dockerode
 *  `Exec` handle and `docker.getExec(id)` satisfy it. */
type ExecInspectable = { inspect(): Promise<Dockerode.ExecInspectInfo> };

/**
 * The exec's REAL exit code — never a guess.
 *
 * dockerode still reports `Running:true / ExitCode:null` in the window right
 * after the output stream ends, and reading that window as `?? 0` turns a FAILED
 * command into an apparent success: a truncated `pg_dump` gets stored and marked
 * good (discovered only at restore), and `./gen_key.sh` exiting 2 with "boom" on
 * stdout gets persisted AS the key. Poll for the real exit (bounded ~5s), then
 * FAIL rather than assume — an undeterminable exit code is not a success.
 *
 * Shared by `execInContainer` here and the backup dump/restore executors so the
 * "don't trust the null window" rule can't drift between them. `label` names the
 * exec in the error when the caller has an id to give (the backup path does).
 */
export async function resolveExecExitCode(exec: ExecInspectable, label?: string): Promise<number> {
  let info = await exec.inspect();
  for (let i = 0; info.Running && i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    info = await exec.inspect();
  }
  const who = label ? `exec ${label}` : "exec";
  if (typeof info.ExitCode !== "number") {
    throw new Error(
      info.Running
        ? `${who} still running 5s after its output ended — exit code unknown`
        : `${who} reported no exit code`,
    );
  }
  return info.ExitCode;
}

/** Map a restart policy, including Compose's `on-failure:<max-retries>` form, to
 *  Docker's HostConfig shape. Exported for unit tests. */
export function resolveRestartPolicy(policy?: string) {
  const name = policy?.trim() ?? "always";
  const retries = /^on-failure:(\d+)$/.exec(name);
  if (retries) return { Name: "on-failure", MaximumRetryCount: Number(retries[1]) };
  return RESTART_POLICIES[name] ?? RESTART_POLICIES.always;
}

/**
 * The east-west DNS aliases a container answers to on its project network: the
 * primary name (service name / project slug) plus any operator-chosen extras,
 * with falsy entries and duplicates (incl. an extra equal to the primary)
 * dropped so Docker's `EndpointsConfig.Aliases` never carries a dead or repeated
 * name. Order-stable, primary first. Pure — unit-tested in docker-aliases.test.ts.
 */
export function buildNetworkAliases(primary: string, extras?: string[]): string[] {
  return [primary, ...(extras ?? [])].filter((a, i, arr) => Boolean(a) && arr.indexOf(a) === i);
}

// ── Docker discovery normalizers (label-agnostic inspection) ─────────────────

/** dockerode list/inspect Mount → normalized DockerMount. Both shapes share the
 *  Type/Name/Source/Destination/RW fields this reads. */
function normalizeDockerMount(m: {
  Type?: string;
  Name?: string;
  Source?: string;
  Destination?: string;
  RW?: boolean;
}): DockerMount {
  return {
    type: m.Type ?? "volume",
    ...(m.Name ? { name: m.Name } : {}),
    ...(m.Source ? { source: m.Source } : {}),
    destination: m.Destination ?? "",
    rw: m.RW !== false,
  };
}

/** Coerce dockerode Cmd/Entrypoint (string | string[] | null) → string[] | undefined. */
function toStringArray(v: string | string[] | null | undefined): string[] | undefined {
  if (v == null) return undefined;
  const arr = Array.isArray(v) ? v : [v];
  return arr.length > 0 ? arr : undefined;
}

/** Normalized port list from a container inspect: published ports (with host
 *  bindings) from NetworkSettings.Ports, plus exposed-only ports from
 *  Config.ExposedPorts that were never published. */
function normalizeInspectPorts(data: Dockerode.ContainerInspectInfo): DockerPortBinding[] {
  const out: DockerPortBinding[] = [];
  const seen = new Set<string>();
  const parseKey = (key: string): { port: number; proto: string } | null => {
    const [portStr, proto] = key.split("/");
    const port = Number(portStr);
    return Number.isFinite(port) ? { port, proto: proto || "tcp" } : null;
  };

  const nsPorts = (data.NetworkSettings?.Ports ?? {}) as Record<
    string,
    Array<{ HostIp?: string; HostPort?: string }> | null
  >;
  for (const [key, bindings] of Object.entries(nsPorts)) {
    const parsed = parseKey(key);
    if (!parsed) continue;
    seen.add(key);
    if (bindings && bindings.length > 0) {
      for (const b of bindings) {
        out.push({
          privatePort: parsed.port,
          ...(b.HostPort ? { publicPort: Number(b.HostPort) } : {}),
          type: parsed.proto,
          ...(b.HostIp ? { ip: b.HostIp } : {}),
        });
      }
    } else {
      out.push({ privatePort: parsed.port, type: parsed.proto });
    }
  }

  // NetworkSettings.Ports is only populated while the container RUNS; a stopped
  // container reports its published ports in HostConfig.PortBindings instead.
  // Read that as a fallback so a stopped service's port mapping isn't lost.
  const hostBindings = (data.HostConfig?.PortBindings ?? {}) as Record<
    string,
    Array<{ HostIp?: string; HostPort?: string }> | null
  >;
  for (const [key, bindings] of Object.entries(hostBindings)) {
    if (seen.has(key)) continue;
    const parsed = parseKey(key);
    if (!parsed) continue;
    seen.add(key);
    if (bindings && bindings.length > 0) {
      for (const b of bindings) {
        out.push({
          privatePort: parsed.port,
          ...(b.HostPort ? { publicPort: Number(b.HostPort) } : {}),
          type: parsed.proto,
          ...(b.HostIp ? { ip: b.HostIp } : {}),
        });
      }
    } else {
      out.push({ privatePort: parsed.port, type: parsed.proto });
    }
  }

  const exposed = (data.Config?.ExposedPorts ?? {}) as Record<string, object>;
  for (const key of Object.keys(exposed)) {
    if (seen.has(key)) continue;
    const parsed = parseKey(key);
    if (parsed) out.push({ privatePort: parsed.port, type: parsed.proto });
  }
  return out;
}

/**
 * Interface an extra compose port binds when its spec pins none. Loopback, NOT
 * Docker's all-interfaces default: a compose service's ports the edge does not
 * front would otherwise land directly on the public network, bypassing the
 * edge's TLS/rate-limit/rules — and because Docker inserts its publish rules as
 * nat-table DNAT (evaluated before the filter INPUT chain), a host ufw/nftables
 * allow-list does NOT block them. Publishing publicly must be a deliberate
 * choice: write the interface into the spec ("0.0.0.0:8080:80"), preserved below.
 */
const DEFAULT_EXTRA_PORT_HOST_IP = "127.0.0.1";

/** One container port can be published on several host ports ("8080:80" and
 *  "8081:80"), so bindings accumulate per key; an exact repeat is kept once. */
function addPortBinding(
  portBindings: Record<string, { HostIp?: string; HostPort: string }[]>,
  key: string,
  binding: { HostIp: string; HostPort: string },
) {
  const existing = (portBindings[key] ??= []);
  if (!existing.some((b) => b.HostIp === binding.HostIp && b.HostPort === binding.HostPort))
    existing.push(binding);
}

/** Parse port specs ("8080:3000", "3000", "127.0.0.1:8080:80") into Docker
 *  ExposedPorts + PortBindings. Exported for unit tests. */
export function parsePortBindings(
  portSpecs: string[],
  routedPorts: readonly (number | undefined)[] = [],
): {
  exposedPorts: Record<string, object>;
  portBindings: Record<string, { HostIp?: string; HostPort: string }[]>;
} {
  const exposedPorts: Record<string, object> = {};
  const portBindings: Record<string, { HostIp?: string; HostPort: string }[]> = {};
  const bindLoopback = (key: string) => {
    exposedPorts[key] = {};
    addPortBinding(portBindings, key, { HostIp: DEFAULT_EXTRA_PORT_HOST_IP, HostPort: "" });
  };
  for (const spec of portSpecs) {
    // A protocol suffix ("/udp", "/sctp") applies to the container port and sits
    // at the very end of the spec. Strip it first, then split host:container.
    // Anything other than udp/sctp (including omitted) is tcp, matching Docker.
    const slashIdx = spec.lastIndexOf("/");
    const rawProto = slashIdx >= 0 ? spec.slice(slashIdx + 1).toLowerCase() : "";
    const protocol = rawProto === "udp" || rawProto === "sctp" ? rawProto : "tcp";
    const mapping = slashIdx >= 0 ? spec.slice(0, slashIdx) : spec;

    const parts = mapping.split(":");
    if (parts.length === 1) {
      // containerPort only → Docker assigns a random host port, bound to
      // loopback (see DEFAULT_EXTRA_PORT_HOST_IP).
      bindLoopback(`${parts[0]}/${protocol}`);
    } else {
      // [hostIp:]hostPort:containerPort. Parse from the RIGHT so both the
      // 2-part (hostPort:containerPort) and 3-part IP-scoped form
      // ("127.0.0.1:8080:80" — a loopback-only publish, which the dashboard
      // editor emits) work; anything before hostPort is the host IP.
      const containerPort = parts[parts.length - 1]!;
      const hostPort = parts[parts.length - 2]!;
      const hostIp = parts.length > 2 ? parts.slice(0, -2).join(":") : undefined;
      const key = `${containerPort}/${protocol}`;
      exposedPorts[key] = {};
      // An explicit interface (including "0.0.0.0" to publish deliberately) is
      // preserved verbatim; only a spec with no pinned interface falls back to
      // loopback rather than Docker's all-interfaces default.
      addPortBinding(portBindings, key, {
        HostIp: hostIp || DEFAULT_EXTRA_PORT_HOST_IP,
        HostPort: hostPort,
      });
    }
  }
  // Preserve pinned bindings. Only missing route ports need an automatic loopback binding.
  for (const port of routedPorts) {
    if (!port) continue;
    const key = `${port}/tcp`;
    if (!exposedPorts[key]) bindLoopback(key);
  }
  return { exposedPorts, portBindings };
}

/**
 * Build the Docker build-context tar stream OURSELVES, mirroring dockerode's own
 * `prepareBuildContext` (tar-fs pack → gzip) but with an `'error'` handler
 * dockerode never attaches.
 *
 * When you pass `{ context, src }`, dockerode builds this pack internally and
 * pipes it into the request with NO error listener (its lib/util.js). tar-fs
 * walks the tree readdir → lstat; if a file listed by readdir is gone by its
 * lstat — an antivirus/editor/temp-cleaner racing the walk, or (the #448 repro)
 * our own premature context cleanup — the Pack emits an `'error'`, and because
 * `pipe()` does not forward source errors it is unhandled and takes down the
 * ENTIRE API process. Owning the pack lets us capture that, abort the in-flight
 * build request so it can't hang on a truncated body, and fail only the deploy.
 *
 * Passing the resulting STREAM (not `{ context }`) to buildImage routes through
 * dockerode's pass-through branch. A leading context-directory header avoids
 * a pre-response transport stall observed with Bun 1.3.3 and BuildKit.
 */
export function packBuildContext(
  contextDir: string,
  entries: string[],
  cancelSignal?: AbortSignal,
  ignoreContextPath?: (relativePosixPath: string) => boolean,
): {
  body: NodeJS.ReadableStream;
  abortSignal: AbortSignal;
  abort: (reason?: unknown) => void;
  detachCancellation: () => void;
  takeError: () => Error | null;
} {
  const controller = new AbortController();
  const abort = (reason?: unknown) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  // tar-fs hands the predicate an absolute path; `.dockerignore` matches
  // context-relative ones. Only set when the tree was NOT pruned destructively
  // (per-service build contexts) — see ResolvedDockerfile.ignoreContextPath.
  const ignore = ignoreContextPath
    ? (absolutePath: string) =>
        ignoreContextPath(relative(contextDir, absolutePath).split(sep).join("/"))
    : undefined;
  // Emit only the root metadata first, then walk the original explicit entries.
  // Recursively packing "." would expand the allowlist and hide missing-entry
  // errors, so share the pack without walking any root children here.
  const pack = tarFs.pack(contextDir, {
    entries: ["."],
    ignore: () => true,
    finalize: false,
    finish: (rootPack) => {
      tarFs.pack(contextDir, { entries, ignore, pack: rootPack });
    },
  });
  const body = pack.pipe(createGzip());
  let contextError: Error | null = null;
  const capture = (err: unknown) => {
    contextError ??= err instanceof Error ? err : new Error(String(err));
    abort(contextError);
  };
  // A cancelled build has to abort the in-flight buildImage request too: dockerode
  // forwards `abortSignal` to it, and on this path there is no remote process to
  // kill — aborting the request is the only thing that stops the daemon's build.
  const onCancel = () => abort(cancelSignal?.reason);
  if (cancelSignal) {
    if (cancelSignal.aborted) abort(cancelSignal.reason);
    else cancelSignal.addEventListener("abort", onCancel, { once: true });
  }
  // pipe() does NOT forward source errors, so a tar-fs walk failure is only
  // observable on the pack itself — this listener is what keeps it from killing
  // the process. Guard the gzip side too for completeness.
  pack.once("error", capture);
  body.once("error", capture);
  return {
    body,
    abortSignal: controller.signal,
    abort,
    // Once buildImage has returned the response stream, streamDockerodeBuild
    // owns cancellation. It briefly keeps that stream alive to receive Docker's
    // exact intermediate-container id before aborting the request.
    detachCancellation: () => cancelSignal?.removeEventListener("abort", onCancel),
    takeError: () => contextError,
  };
}

/**
 * Convert a parsed compose healthcheck into a Docker Engine Healthcheck object.
 * `test` string → `["CMD-SHELL", cmd]`; `test` array → `["CMD", ...argv]`;
 * `disable` → `["NONE"]` (turns off an image's baked-in check). Returns
 * undefined when there's nothing to configure so the image default stands.
 *
 * App catalog and migration payloads can preserve the original Docker
 * `CMD` / `CMD-SHELL` / `NONE` prefix in the `test` array, so an array that
 * already starts with one of those is honored as written instead of having an
 * extra `CMD` prepended — which is what `docker compose` does with the same
 * list, and what the engine needs to run the check at all.
 */
export function toDockerHealthcheck(
  hc?: ComposeHealthcheck,
):
  | { Test: string[]; Interval?: number; Timeout?: number; Retries?: number; StartPeriod?: number }
  | undefined {
  if (!hc) return undefined;
  if (hc.disable) return { Test: ["NONE"] };

  let Test: string[] | undefined;
  if (typeof hc.test === "string" && hc.test.trim()) {
    Test = ["CMD-SHELL", hc.test];
  } else if (Array.isArray(hc.test) && hc.test.length > 0) {
    const head = hc.test[0];
    // `["NONE"]` is compose's other way to say `disable` — prepending `CMD` to it
    // asks the engine to exec a binary named NONE, so the container the author
    // wanted UNchecked reports unhealthy forever.
    if (head === "NONE") return { Test: ["NONE"] };
    Test = head === "CMD" || head === "CMD-SHELL" ? [...hc.test] : ["CMD", ...hc.test];
  }
  if (!Test) return undefined;

  const Interval = parseComposeDurationNs(hc.interval);
  const Timeout = parseComposeDurationNs(hc.timeout);
  const StartPeriod = parseComposeDurationNs(hc.startPeriod);
  return {
    Test,
    ...(Interval !== undefined && { Interval }),
    ...(Timeout !== undefined && { Timeout }),
    ...(typeof hc.retries === "number" && { Retries: hc.retries }),
    ...(StartPeriod !== undefined && { StartPeriod }),
  };
}

/**
 * Map compose `stop_signal` / `stop_grace_period` (carried on `advanced`) to the
 * container's top-level `StopSignal` / `StopTimeout` (#388). `StopTimeout` is
 * whole seconds while a compose grace period is a duration ("30s", "1m"): parse
 * to ns and round. A graceful shutdown never wants LESS time than asked, so a
 * positive sub-second grace clamps up to one second rather than truncating to
 * "kill now"; an explicit zero stays zero. Returns an empty object when neither
 * is set so the spread adds no keys and Docker keeps its defaults (SIGTERM/10s).
 * A grace period that isn't a whole duration ("soon", and "1m30" too) counts as
 * unset rather than being half-read into a shorter one.
 */
export function toStopConfig(advanced?: ComposeAdvanced): {
  StopSignal?: string;
  StopTimeout?: number;
} {
  const out: { StopSignal?: string; StopTimeout?: number } = {};
  const signal = advanced?.stopSignal?.trim();
  if (signal) out.StopSignal = signal;
  const graceNs = parseComposeDurationNs(advanced?.stopGracePeriod);
  if (graceNs !== undefined) {
    out.StopTimeout = graceNs <= 0 ? 0 : Math.max(1, Math.round(graceNs / 1_000_000_000));
  }
  return out;
}

/** Compose device groups map one-for-one to Docker requests. Invalid requests fail before create. */
export function toDeviceRequests(
  gpus?: ComposeGpuConfig["gpus"] | null,
): NonNullable<Dockerode.ContainerCreateOptions["HostConfig"]>["DeviceRequests"] {
  const requests = normalizeComposeGpuRequests(gpus);
  if (requests.length === 0) return undefined;
  return requests.map((request) => ({
    Driver: "nvidia",
    ...(request.deviceIds
      ? { DeviceIDs: request.deviceIds }
      : { Count: request.count === undefined || request.count === "all" ? -1 : request.count }),
    Capabilities: [[...new Set([...(request.capabilities ?? []), "gpu"])]],
    ...(request.options && { Options: request.options }),
  }));
}

/** Capture live GPU settings for adoption. Absence is recorded, not filled from a stale Compose file. */
export function inspectGpuConfig(
  host: Dockerode.ContainerInspectInfo["HostConfig"] | null | undefined,
): ComposeGpuConfig {
  const gpu: ComposeGpuConfig = {};
  if (!host) return gpu;
  if (host.Runtime === "nvidia") gpu.runtime = "nvidia";
  const requests = (host.DeviceRequests ?? []).filter(
    (request) =>
      request.Driver?.startsWith("nvidia") ||
      request.Capabilities?.some((group) => group.includes("gpu")),
  );
  if (requests.length) {
    gpu.gpus = normalizeComposeGpuRequests(
      requests.map((request) => {
        if ((request.Capabilities?.length ?? 0) > 1)
          throw new ValidationError(
            "GPU requests with alternative capability groups cannot be imported safely",
          );
        return {
          driver: request.Driver || "nvidia",
          ...(request.DeviceIDs?.length
            ? { deviceIds: request.DeviceIDs }
            : { count: request.Count === -1 ? "all" : (request.Count ?? 0) }),
          ...(request.Capabilities?.[0]?.length && { capabilities: request.Capabilities[0] }),
          ...(request.Options && { options: request.Options }),
        };
      }),
    );
    if (gpu.gpus.length === 1) gpu.gpus = gpu.gpus[0];
  }
  return gpu;
}


/**
 * Detect whether a buffer chunk starts with Docker's 8-byte multiplexed
 * stream header (stream_type | 0 | 0 | 0 | size_be32).
 */
function hasDockerFrameHeader(buf: Buffer, offset = 0): boolean {
  return (
    buf.length >= offset + 8 &&
    (buf[offset] === 1 || buf[offset] === 2) &&
    buf[offset + 1] === 0 &&
    buf[offset + 2] === 0 &&
    buf[offset + 3] === 0
  );
}

/**
 * Split a COMPLETE Docker multiplexed buffer into its frames, keeping which
 * stream each one came from (1 = stdout, 2 = stderr).
 *
 * Parsing the whole buffer at once (rather than per chunk) is what makes this
 * correct when a frame straddles a chunk boundary. A buffer that isn't framed at
 * all — Tty:true output, or a daemon that didn't multiplex — yields a single
 * stdout frame, so callers can run it unconditionally.
 */
export function splitDockerFrames(buf: Buffer): Array<{ stdout: boolean; data: Buffer }> {
  const frames: Array<{ stdout: boolean; data: Buffer }> = [];
  let offset = 0;
  while (offset < buf.length) {
    if (hasDockerFrameHeader(buf, offset)) {
      const size = buf.readUInt32BE(offset + 4);
      frames.push({
        stdout: buf[offset] !== 2,
        data: buf.subarray(offset + 8, offset + 8 + size),
      });
      offset += 8 + size;
    } else {
      frames.push({ stdout: true, data: buf.subarray(offset) });
      break;
    }
  }
  return frames;
}

/** Strip Docker multiplexed frame headers from a complete log buffer. */
function stripDockerHeaders(buf: Buffer): string {
  return splitDockerFrames(buf)
    .map((f) => f.data.toString("utf-8"))
    .join("");
}

/** Parse a Docker timestamp-prefixed log line into timestamp + message. */
function parseTimestampedLine(line: string): { timestamp: string; message: string } {
  const spaceIdx = line.indexOf(" ");
  return {
    timestamp: spaceIdx > 0 ? line.slice(0, spaceIdx) : new Date().toISOString(),
    message: spaceIdx > 0 ? line.slice(spaceIdx + 1) : line,
  };
}

/** Extract first host port and first container IP from an inspected container */
/** First non-empty IPAddress across a container's networks — the `docker ps`
 *  list view carries the same network map as inspect, so both paths agree. */
function firstNetworkIp(networks: unknown): string | undefined {
  for (const net of Object.values((networks ?? {}) as Record<string, { IPAddress?: string }>)) {
    if (net?.IPAddress) return net.IPAddress;
  }
  return undefined;
}

function extractNetworkInfo(data: { NetworkSettings?: any; HostConfig?: any }): {
  ip?: string;
  hostPort?: number;
  hostPortByContainerPort?: Record<number, number>;
} {
  let ip: string | undefined;
  for (const net of Object.values(data.NetworkSettings?.Networks ?? {}) as any[]) {
    if (net.IPAddress) {
      ip = net.IPAddress;
      break;
    }
  }
  const liveBindings = (data.NetworkSettings?.Ports ?? {}) as Record<
    string,
    Array<{ HostIp?: string; HostPort?: string }> | null
  >;
  const configuredBindings = (data.HostConfig?.PortBindings ?? {}) as Record<
    string,
    Array<{ HostIp?: string; HostPort?: string }> | null
  >;
  // Docker clears NetworkSettings.Ports when a container stops, while retaining
  // the publish declaration in HostConfig.PortBindings. Read the live table when
  // it has a concrete binding and otherwise fall back per key to HostConfig. A
  // stopped app must keep every routed reservation; losing these mappings is what
  // allows its old vhost port to be handed to another project.
  const publishedPorts: DockerPortBinding[] = [];
  for (const key of new Set([...Object.keys(liveBindings), ...Object.keys(configuredBindings)])) {
    const [containerRaw, protocol = "tcp"] = key.split("/");
    const containerPort = Number(containerRaw);
    const live = liveBindings[key];
    const bindings =
      live && live.some((binding) => binding?.HostPort) ? live : configuredBindings[key];
    for (const binding of bindings ?? []) {
      publishedPorts.push({
        privatePort: containerPort,
        publicPort: Number(binding?.HostPort),
        type: protocol,
        ...(binding?.HostIp ? { ip: binding.HostIp } : {}),
      });
    }
  }
  const { hostPort, hostPortByContainerPort } = dockerPublishedPortInfo(publishedPorts);
  return {
    ip,
    hostPort,
    ...(hostPortByContainerPort ? { hostPortByContainerPort } : {}),
  };
}

/**
 * Parse the reference `docker load` printed. It emits either
 * "Loaded image: <repo:tag>" (the tar carried RepoTags) or "Loaded image ID:
 * sha256:<configId>" (a save-by-id tar is untagged). Returns the last such ref
 * — that's the loadable handle on THIS daemon (the config id, not the source's
 * possibly-a-RepoDigest id), which the caller retags.
 */
function parseLoadedImageRef(output: string): string | undefined {
  const matches = [...(output || "").matchAll(/Loaded image(?: ID)?:\s*(\S+)/gi)];
  return matches.length ? matches[matches.length - 1][1].trim() : undefined;
}

/**
 * Deadline for OPENING the event stream — never for the stream itself.
 *
 * `timeout: 0` below removes docker-modem's inactivity timeout, which a long-lived
 * stream must not have, and with it the only bound on the request that opens one. A
 * half-open SSH bridge accepts the connection and answers nothing, so without this
 * the `getEvents` promise never settles: the caller's connect attempt is wedged for
 * the life of the process, holding a bridge, never reconnecting, and — since it is an
 * accelerator — failing silently.
 */
const EVENT_CONNECT_TIMEOUT_MS = 20_000;

/** Container actions we ask the daemon for; `health_status` arrives suffixed. */
const CONTAINER_EVENT_ACTIONS = [
  "die",
  "oom",
  "kill",
  "stop",
  "restart",
  "start",
  "destroy",
  "health_status",
] as const;

/**
 * One line of Docker's `/events` NDJSON → a normalized event, or `null` when the
 * line carries nothing a consumer acts on: an action we never asked for, a
 * `health_status` that is neither `healthy` nor `unhealthy` (`starting` is the
 * grace period the healthcheck author asked for), or a malformed frame. Returning
 * null rather than throwing is deliberate — one garbage line must not kill a
 * long-lived subscription.
 *
 * BOTH healthcheck edges are kept. `unhealthy` is the fault; `healthy` is the
 * recovery, and it is the only signal that one happened — a container whose
 * healthcheck starts passing again never stopped, so no `start` event follows it.
 * Dropping it left recovery from an unhealthy incident on the 60s poll while the
 * fault itself was detected in seconds.
 *
 * Pure, so the wire format is testable without a daemon.
 */
export function parseContainerEventLine(line: string): ContainerLifecycleEvent | null {
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    // Valid JSON that isn't an object — `null` most of all, which is truthy-checked
    // into a property read below and would throw inside the stream's data handler,
    // taking the whole subscription down with it.
    if (!parsed || typeof parsed !== "object") return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const actor = raw.Actor as { ID?: unknown } | undefined;
  const containerId =
    typeof actor?.ID === "string" && actor.ID
      ? actor.ID
      : typeof raw.id === "string" && raw.id
        ? raw.id
        : "";
  if (!containerId) return null;

  // Modern daemons send `Action`; pre-1.22 payloads send `status`.
  const rawAction = (
    typeof raw.Action === "string" ? raw.Action : typeof raw.status === "string" ? raw.status : ""
  ).trim();
  if (!rawAction) return null;

  let action: ContainerLifecycleEvent["action"];
  if (rawAction.startsWith("health_status")) {
    // "health_status: unhealthy" — the colon-suffixed form is the only shape.
    const status = rawAction.split(":")[1]?.trim();
    if (status !== "unhealthy" && status !== "healthy") return null;
    action = status;
  } else if ((CONTAINER_EVENT_ACTIONS as readonly string[]).includes(rawAction)) {
    action = rawAction as ContainerLifecycleEvent["action"];
  } else {
    return null;
  }

  const timeNano = typeof raw.timeNano === "number" ? raw.timeNano : null;
  const atSeconds =
    typeof raw.time === "number"
      ? raw.time
      : timeNano !== null
        ? Math.floor(timeNano / 1e9)
        : Math.floor(Date.now() / 1000);

  return { containerId, action, atSeconds };
}

// ─── Docker runtime ──────────────────────────────────────────────────────────

/**
 * The env every container a deployment starts gets: the running app (`deploy`)
 * and its release commands (`runReleaseCommand`) both take it from here, so a
 * migration can never resolve a different DSN, PATH or PORT than the app it
 * prepares. A worker (`portless`) listens on nothing, so injecting PORT would be a
 * lie the app might bind to — it is omitted there (#538-B). `dropped` is what
 * `splitRuntimeEnv` refused, returned so each caller can say so in its own log.
 */
function deploymentContainerEnv(config: DeployConfig): { env: string[]; dropped: string[] } {
  const projectEnv = splitRuntimeEnv(config.envVars);
  return {
    env: [
      ...(config.portless ? [] : [`PORT=${config.port}`]),
      `NODE_ENV=${config.environment === "production" ? "production" : "development"}`,
      ...projectEnv.entries.map(([k, v]) => `${k}=${v}`),
    ],
    dropped: projectEnv.dropped,
  };
}

export class DockerRuntime implements RuntimeAdapter {
  private readonly replicas = new DockerReplicas(this);

  setOperationSignal(signal: AbortSignal): void { this.replicas.setOperationSignal(signal); }

  async prepareDeployment(config: DeployConfig): Promise<void> {
    await this.replicas.prepare(config);
  }

  async prepareServiceWorkload(config: MultiServiceDeployConfig): Promise<void> {
    await this.replicas.prepare(config);
  }

  async readinessTargets(ref: string): Promise<string[]> {
    if (!isDockerReplicaRef(ref)) return [ref];
    return (await this.replicas.members(ref)).members.map(member => member.Id);
  }

  async status(ref: string): Promise<import("@repo/core").ClusterWorkloadStatus> {
    if (isDockerReplicaRef(ref)) return this.replicas.status(ref);
    const sample = await this.sampleStability(ref);
    const ready = sample.state === "running" && !sample.oomKilled && sample.health !== "unhealthy" && sample.health !== "starting";
    return { desired: 1, ready: Number(ready), available: Number(ready), updated: 1, generation: 1, observedGeneration: 1, message: null,
      pods: [{ name: "Instance 1", nodeName: null, ready, phase: sample.state, restarts: sample.restartCount }] };
  }
  /** Stable creation identity, also recorded before a role handover mutates Docker. */
  static deploymentContainerName(
    config: Pick<DeployConfig, "runtimeName" | "projectId" | "deploymentId" | "replicas" | "networkAlias" | "slug">,
    role?: { name: string; replica: number },
  ): string {
    if (!role && (config.replicas ?? 1) > 1)
      return replicaContainerName(replicaGroupIdentity(config.projectId, config.deploymentId, config.networkAlias ?? config.slug ?? config.projectId), 0);
    const web = `openship-${config.runtimeName || config.projectId}-${config.deploymentId}`;
    return role ? `${web}-${role.name}-${role.replica}` : web;
  }

  /** An exact journal reference is still subject to the daemon's ownership labels. */
  async findOwnedDeploymentContainer(
    reference: string,
    owner: { projectId: string; deploymentId: string; role?: string },
  ): Promise<string | null> {
    let info: Dockerode.ContainerInspectInfo;
    try {
      info = isDockerReplicaRef(reference)
        ? await this.replicas.anchor(reference)
        : await this.docker.getContainer(reference).inspect();
    } catch (error) {
      if (isDockerNotFoundError(error)) return null;
      throw error;
    }
    const labels = info.Config.Labels ?? {};
    if (
      labels[OPENSHIP_LABEL.project] !== owner.projectId ||
      labels[OPENSHIP_LABEL.deployment] !== owner.deploymentId ||
      (owner.role ? labels[OPENSHIP_LABEL.role] !== owner.role : !!labels[OPENSHIP_LABEL.role])
    ) {
      throw new Error(
        "The recorded deployment container belongs to a different workload; recovery was refused",
      );
    }
    if (labels[REPLICA_GROUP_LABEL] && labels[REPLICA_INDEX_LABEL] === "0") {
      const ref = dockerReplicaRef(labels[REPLICA_GROUP_LABEL]);
      // A journal can name the group, its anchor name, or its physical ID.
      if (!isDockerReplicaRef(reference) && (await this.replicas.anchor(ref)).Id !== info.Id)
        throw new Error("The recorded replica gateway does not belong to this workload");
      return ref;
    }
    return info.Id;
  }
  readonly name: string = "docker";
  /** Declared as a list so a subclass can narrow it (see CloudDockerRuntime). */
  static readonly CAPABILITIES: readonly RuntimeCapability[] = [
    "build",
    "prebuiltImage",
    "deploy",
    "multiServiceDeploy",
    "stop",
    "start",
    "restart",
    "destroy",
    "containerInfo",
    "runtimeLogs",
    "streamLogs",
    "usage",
    "containerIp",
    "rollback",
    "serviceShell",
    "projectContainerSweep",
    "deploymentContainerQuery",
    "hostContainerQuery",
    "stabilityProbe",
    "containerEvents",
    // Docker implements `inContainerExecutor` but had never DECLARED the capability.
    // Nothing gated on it (every caller tested for the method), so the omission was
    // invisible — but it meant the honest answer to supports("inContainerExec") was
    // wrong for the one runtime that best supports it.
    "inContainerExec",
    // A docker exec lands in the container's own namespaces, so a command run
    // through it cannot reach the host. Bare deliberately does NOT declare this.
    "isolatedExec",
    "dockerHost",
    "replicas",
    "releaseCommand",
    "roles",
  ];
  readonly capabilities: ReadonlySet<RuntimeCapability> = new Set(DockerRuntime.CAPABILITIES);

  /** Docker honors every extended compose key we currently support. */
  readonly unsupportedComposeKeys: ReadonlySet<keyof ComposeAdvanced> = new Set();

  private _docker!: Dockerode;
  /** Memoized `Docker /info.SwapLimit`. Undefined = this daemon did not report it. */
  private swapLimitSupport?: Promise<boolean | undefined>;
  /** Underlying dockerode instance - exposed for advanced usage */
  get docker(): Dockerode {
    return this._docker;
  }
  /** Connection config this runtime was created with */
  readonly connectionOptions?: DockerConnectionOptions;
  /** Resolved transport - single switch point for socket / ssh / tcp */
  readonly transport: DockerTransport;
  private readonly systemManager: DockerSystemManager | null;
  private readonly provisionLock?: ProvisionLock;
  protected constructor(
    opts?: DockerConnectionOptions,
    systemManager?: DockerSystemManager | null,
    provisionLock?: ProvisionLock,
  ) {
    this.connectionOptions = opts;
    this.transport = resolveDockerTransport(opts);
    this.systemManager = systemManager ?? null;
    this.provisionLock = provisionLock;
  }

  /**
   * Build a runtime and stand up its transport. Async because the SSH
   * transport binds a loopback bridge whose port is only known after listen();
   * socket/TCP transports resolve their options synchronously.
   */
  static async create(
    opts?: DockerConnectionOptions,
    systemManager?: DockerSystemManager | null,
    provisionLock?: ProvisionLock,
  ): Promise<DockerRuntime> {
    const runtime = new DockerRuntime(opts, systemManager, provisionLock);
    try {
      await runtime.initializeDocker();
      return runtime;
    } catch (error) {
      await runtime.dispose();
      throw error;
    }
  }

  protected async initializeDocker(): Promise<void> {
    this._docker = new Dockerode(await this.transport.establish());
    if (this.transport.openStream) {
      setDockerodeRawStreamFactory(this._docker, this.transport.openStream);
    }
    // dockerode opens BuildKit's reverse h2c session through `node:http`; Bun
    // rejects Docker's 101 response as UnrequestedUpgrade (#745). Keep
    // dockerode's gRPC session implementation, but carry that one upgrade over
    // the raw daemon connection just like service exec/attach already do.
    if ((process.versions as NodeJS.ProcessVersions & { bun?: string }).bun) {
      installDockerodeBuildKitSessionWorkaround(this._docker);
    }
  }

  supports(cap: RuntimeCapability): boolean {
    return this.capabilities.has(cap);
  }

  async dispose(): Promise<void> {
    // Tear down the SSH transport's loopback bridge (no-op for socket/TCP).
    await this.transport.close();
  }

  // ─── Health check ──────────────────────────────────────────────────

  /** Ping the Docker daemon - useful for connection testing */
  async ping(): Promise<boolean> {
    try {
      await this.assertReachable();
      return true;
    } catch (err) {
      // Collapsed to a boolean for liveness callers — but LOG the detailed
      // reason so it isn't lost. Paths that must show the user WHY it failed
      // should call assertReachable() and surface the thrown message instead.
      errorDiagnostics.warn("adapters/runtime/docker", `[docker] daemon unreachable: ${safeErrorMessage(err)}`, err);
      return false;
    }
  }

  /**
   * Assert the Docker daemon is reachable, RETHROWING the underlying error
   * instead of collapsing it to false. For the SSH transport, `preflight()`
   * decides the upstream transport (SSH socket forwarding where it works, else
   * `docker system dial-stdio` over an exec channel — the streamlocal-free path
   * the Bun-compiled desktop needs), then `ping()` is the real end-to-end check
   * over that transport. Use on user-facing paths (e.g. the migration scan) so
   * the real cause reaches the user instead of a generic "not reachable".
   */
  async assertReachable(): Promise<void> {
    await this.ensureDockerFeature();
    await this.transport.preflight();
    await this.docker.ping();
  }

  private async ensureDockerFeature(logger?: BuildLogger): Promise<void> {
    if (!this.systemManager) {
      return;
    }

    await this.systemManager.ensureFeature("deploy", (entry) => {
      logger?.log(entry.message, entry.level);
    });
  }

  /** Get Docker daemon info (version, platform, etc.) */
  async info(): Promise<Record<string, unknown>> {
    return this.docker.info();
  }

  /**
   * Fail before touching the live container when a saved swap-disabled setting
   * cannot be applied. `dockerResourceLimits` enforces the memory-limit
   * requirement; this adds the daemon capability check (`/info.SwapLimit`),
   * which is false on hosts built without swap accounting.
   */
  private async assertSwapSupported(
    resources?: Partial<ResourceConfig> | null,
  ): Promise<void> {
    validateSwapDisabled(resources);
    if (resources?.swapDisabled !== true) return;

    let supported: boolean | undefined;
    try {
      supported = await (this.swapLimitSupport ??= this.docker
        .info()
        .then((info) => (typeof info.SwapLimit === "boolean" ? info.SwapLimit : undefined)));
    } catch (error) {
      // A transient probe failure must not be remembered as "unsupported".
      this.swapLimitSupport = undefined;
      throw new AppError(
        `Could not verify this Docker host's swap support before deploying: ${safeErrorMessage(error)}`,
        503,
        "SWAP_DISABLED_HOST_PROBE_FAILED",
      );
    }

    if (supported !== true) {
      throw new AppError(
        supported === false
          ? 'This Docker host cannot disable container swap (swap accounting is disabled). Enable swap accounting on the host or turn off "Disable swap" for this service.'
          : 'This Docker host did not report swap-limit support. Verify its swap accounting or turn off "Disable swap" for this service.',
        422,
        "SWAP_DISABLED_UNSUPPORTED_HOST",
      );
    }
  }

  // ── Image naming ────────────────────────────────────────────────────────

  /** Canonical image tag for a build session. */
  private imageTag(slug: string | undefined, sessionId: string): string {
    const name = slug ? `openship/${slug}` : `openship/build`;
    return `${name}:${sessionId}`;
  }

  /** Labels applied to both build images and deploy containers. */
  private labels(config: {
    deploymentId?: string;
    projectId: string;
    sessionId?: string;
    service?: string;
  }) {
    const l: Record<string, string> = {
      [OPENSHIP_LABEL.project]: config.projectId,
    };
    if (config.deploymentId) l[OPENSHIP_LABEL.deployment] = config.deploymentId;
    if (config.sessionId) l[OPENSHIP_LABEL.build] = config.sessionId;
    // Present on single-app containers that joined the project network; lets the
    // label-scoped reconcileNetworkMembership re-alias them after an out-of-band
    // network rebuild, exactly like a compose service.
    if (config.service) l[OPENSHIP_LABEL.service] = config.service;
    return l;
  }

  // ── Build lifecycle ────────────────────────────────────────────────────

  /**
   * Sum the byte size of a directory tree. Best-effort - used only for a
   * human-readable "X MB context streamed" log line. Returns 0 if the
   * walk hits an error rather than failing the build.
   */
  private async estimateContextSize(dir: string): Promise<number> {
    const { stat, readdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    let total = 0;
    const stack: string[] = [dir];
    while (stack.length) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        continue;
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          try {
            const s = await stat(full);
            total += s.size;
          } catch (diagnosticFailure) {
            observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
            /* ignore */
          }
        }
      }
    }
    return total;
  }

  private emitDockerStep(
    logger: BuildLogger,
    step: "clone" | "install" | "build",
    status: "running" | "completed" | "skipped",
    message: string,
  ): void {
    // Mirror the step event to the terminal so users can follow the
    // phases in the build log too - otherwise the terminal stays blank
    // between text logs while the stepper bar quietly advances.
    const label = status === "running" ? "→" : status === "completed" ? "✓" : "↷";
    logger.log(`[${step}] ${label} ${message}`);
    logger.step(step, status, message);
  }

  private handleBuildEvent(
    event: {
      stream?: string;
      error?: string;
      errorDetail?: { message?: string };
      status?: string;
      id?: string;
      progress?: string;
      aux?: unknown;
    },
    logger: BuildLogger,
    trace?: BuildKitTraceDecoder,
    diagnosticContext: DockerBuildDiagnosticContext = {},
  ): { errorMessage?: string; failureHint: string | null } | null {
    const errorMessage = logger.redact(event.errorDetail?.message || event.error || "");
    if (errorMessage) {
      logger.log(errorMessage, "error");
      return {
        errorMessage,
        failureHint: this.extractBuildFailureHint(errorMessage, diagnosticContext) ?? errorMessage,
      };
    }

    // A BuildKit build emits its whole progress stream as protobuf traces instead of
    // `stream` lines, so without this the log would be empty until the final error.
    // The classic builder's `aux` is an OBJECT ({"ID":"sha256:…"}), which is why the
    // string check matters — it is not decoration.
    if (event.id === "moby.buildkit.trace" && typeof event.aux === "string") {
      let hint: string | null = null;
      const lines = trace?.push(event.aux,
        (data, streamId) => logger.observeBuildOutput(data, streamId),
        (data, streamId) => logger.redactBuildOutput(data, streamId),
      );
      for (const line of lines ?? []) {
        const message = logger.redact(line.message);
        // Same treatment the classic builder's `stream` lines get, deliberately: the
        // failure hints (OOM-killed install, wrong rootDirectory, BuildKit refused)
        // are the only thing that turns a bare exit code into an explanation, and
        // BuildKit builds are precisely the ones with no other diagnostic.
        logger.log(message, line.level === "error" ? "error" : parseLogLevel(message));
        hint = chooseDockerBuildFailureHint(
          hint,
          this.extractBuildFailureHint(message, diagnosticContext) ??
            (line.level === "error" ? message : null),
        );
      }
      return { failureHint: hint };
    }

    if (event.stream) {
      const output = logger.observeBuildOutput(event.stream);
      const line = event.stream.trim();
      if (!line) return null;

      const marker = line.match(
        /^\[openship-build\]\s+step=(clone|install|build)\s+status=(running|completed|skipped)$/,
      );
      if (marker) {
        const [, step, status] = marker;
        this.emitDockerStep(
          logger,
          step as "clone" | "install" | "build",
          status as "running" | "completed" | "skipped",
          line,
        );

        // After install completes inside the RUN, Docker still needs to
        // commit layers, run the runtime stage (COPY, etc.), and tag the
        // image. Tell the user we're past the slow part - the rest is
        // fast and not progress-streamed.
        if (status === "completed" && step === "install") {
          logger.log("Finalizing image (layer commit + tag)...");
        }

        return null;
      }

      if (this.isLowSignalDockerLine(line)) {
        return null;
      }

      logger.callback({ timestamp: new Date().toISOString(), message: event.stream, rawData: Buffer.from(event.stream).toString("base64"), level: "info" });
      return { failureHint: this.extractBuildFailureHint(output.trim(), diagnosticContext) };
    }

    if (event.status) {
      const parts = [event.id, event.status, event.progress]
        .filter((p): p is string => Boolean(p?.trim()))
        .map((p) => p.trim());
      if (parts.length) logger.log(parts.join(" "));
    }

    return null;
  }

  // Only the truly-redundant lines get filtered. We KEEP "Step N/M : ..."
  // because that's the user's best progress signal during a long build -
  // it shows which Dockerfile instruction is currently executing.
  //
  // Removed (= now passes through to terminal):
  //   - "Step N/M : ..."  → high-signal, shows progress
  //   - "Successfully built / tagged" → confirms success
  //
  // Still filtered (= noise):
  //   - "---> hash"       → opaque layer hash, no signal for users
  //   - "Running in ..."  → intermediate container id, no signal
  //   - "Removing intermediate container ..." → cleanup chatter
  private static readonly DOCKER_BUILDER_NOISE: RegExp[] = [
    /^--->/i, // ---> abc123def
    /^Running in\s+[a-f0-9]{6,}$/i,
    /^Removing intermediate container\s+[a-f0-9]{6,}$/i,
  ];

  private isLowSignalDockerLine(line: string): boolean {
    return DockerRuntime.DOCKER_BUILDER_NOISE.some((p) => p.test(line));
  }

  private extractBuildFailureHint(
    line: string,
    diagnosticContext: DockerBuildDiagnosticContext = {},
  ): string | null {
    const processFailure = extractDockerBuildFailureHint(line, diagnosticContext);
    if (processFailure) return processFailure;

    // The legacy builder's own wording for "this Dockerfile needs BuildKit". Reached
    // when the syntax sniff missed a construct, or on a remote host whose docker CLI
    // has no buildx plugin — either way the raw message says nothing about what to
    // do, and #634 lost a reporter to exactly that.
    if (/requires? BuildKit|BuildKit is enabled but the buildx component/i.test(line)) {
      return `${line} — this Dockerfile needs BuildKit. Install the docker buildx plugin on the build host (\`docker-buildx-plugin\`), or remove the BuildKit-only instruction.`;
    }

    // The other side of the same coin: this build asked the daemon for BuildKit and
    // the daemon said no (BuildKit disabled in daemon.json, or an engine older than
    // 18.09). Without this the user gets a bare daemon string for a build the classic
    // builder would also have failed, and no way to tell the two apart.
    if (
      /buildkit (is )?(not (supported|enabled)|disabled)|builder version.*not supported/i.test(line)
    ) {
      return `${line} — this Dockerfile needs BuildKit but this Docker daemon has it disabled. Enable it ("features": {"buildkit": true} in daemon.json) or remove the BuildKit-only instruction.`;
    }

    if (/\/workspace\/package\.json/i.test(line) && /ENOENT/i.test(line)) {
      return "Docker build ran from /workspace but package.json was not found there. The configured rootDirectory is likely empty or incorrect.";
    }

    if (/failed to solve|executor failed running|error: build/i.test(line)) {
      return line;
    }

    return null;
  }

  private formatDockerConnectivityError(error: unknown): string {
    const message = safeErrorMessage(error);

    if (/^Cannot reach Docker daemon:/i.test(message)) {
      return message;
    }

    return `Cannot reach Docker daemon: ${message}. ${this.transport.unreachableHint}`;
  }

  /**
   * SSH transport build path. Bypasses dockerode's HTTP-over-SSH upload
   * (which is ~1-2 MB/s and silent) in favor of two well-trodden pieces:
   *
   *   1. `transferLocalDirectory(...)` - defaults to rsync over the
   *      SYSTEM `ssh` binary (NOT the Node `ssh2` library), with native
   *      `--progress` output streamed straight from rsync. ~10-30 MB/s
   *      typical. Lands the context at `/tmp/openship-build-<sessionId>`
   *      on remote. Falls back to tar through the ssh2 channel only if
   *      rsync isn't installed on either side.
   *
   *   2. `executor.streamExec("docker build ...")` - runs native docker
   *      CLI on the remote. Its raw stdout/stderr streams back unfiltered
   *      so the user sees real "Step N/M : ...", layer hashes, install
   *      output, etc. Same logs you'd see SSHing in and running it by hand.
   *
   * Container lifecycle (deploy, stop, logs, etc.) still uses dockerode -
   * only the slow build upload moves to this path.
   */
  /**
   * Ship a prepared context dir to the remote host (rsync via system ssh with
   * native --progress; tar/ssh2 fallback). Reused by both the single-image SSH
   * build and the batch build (which transfers the shared context ONCE).
   */
  private async transferBuildContext(
    contextDir: string,
    remoteContextDir: string,
    log: BuildLogger,
  ): Promise<void> {
    const executor = this.connectionOptions?.executor;
    if (!executor) throw new Error("SSH build path requires an executor on connectionOptions");

    log.log(`Streaming build context to ${remoteContextDir}...`);
    // Wipe stale dir from a previous failed deploy, if any. -rf is safe - the
    // path is namespaced and only ever holds the context we just transferred.
    await executor.exec(`rm -rf ${sq(remoteContextDir)} && mkdir -p ${sq(remoteContextDir)}`);
    // `contextDir` is ALREADY the prepared source tree (prepareSourceTree applied
    // git-truth / cloned the tracked set and stripped `.git`). Transfer it
    // VERBATIM — pass `excludes: []` so the transfer doesn't re-apply the
    // name-based default and delete tracked source (e.g. an `app/.../build`
    // route) that the prepare step deliberately kept.
    //
    // The whole tree ships even when a build narrows its context to a subdirectory:
    // one batch shares one transfer across services whose contexts differ, and the
    // narrowing is applied as the `docker build` cwd on the host. `.dockerignore`
    // for a narrowed context is then applied by the docker CLI itself, from the file
    // that actually sits in that context.
    //
    // Accepted cost: a batch with a narrowed context skips the destructive prune, so
    // tracked-but-dockerignored bulk reaches this host temp dir (removed after the
    // build) where it previously did not. Pruning "everything outside every context"
    // would restore it, but only for batches where NO service builds from the root —
    // and it cannot affect image CONTENT, since docker can never reach outside a
    // context and the dockerode packer applies each context's own file.
    await transferLocalDirectory(
      contextDir,
      { kind: "executor", executor, path: remoteContextDir },
      log,
      { excludes: [] },
    );
  }

  /**
   * Is BuildKit usable on the remote host? Probed, never assumed: a plain `docker`
   * CLI without the buildx plugin HARD-FAILS when BuildKit is requested explicitly
   * ("BuildKit is enabled but the buildx component is missing or broken"), while an
   * unadorned `docker build` on the same box falls back to the legacy builder and
   * works — the same trap {@link buildImage} in system/managed-image.ts documents.
   * So we ask first, and only then opt in.
   *
   * Memoized per adapter instance (one instance ≈ one target daemon), so a compose
   * batch pays a single `docker buildx version` for N images.
   */
  private buildKitProbe: Promise<boolean> | null = null;
  private engineCacheProbe: Promise<boolean> | null = null;

  private async cachedBuildConfig(config: BuildConfig): Promise<BuildConfig> {
    const executor = this.managedBuildCacheExecutor();
    if (config.buildCache === false || process.env.OPENSHIP_BUILD_CACHE_MOUNTS === "false" ||
        config.envVars?.OPENSHIP_BUILD_CACHE_MOUNTS === "false")
      return { ...config, buildCache: false };
    if (executor) return { ...config, buildCache: await this.remoteBuildKitAvailable() };
    // Do not trade away explicit Engine-API CPU/RAM limits to gain cache mounts.
    if (Object.keys(dockerBuildResourceLimits(config.resources)).length || !this._docker?.version)
      return { ...config, buildCache: false };
    try {
      const available = await (this.engineCacheProbe ??= this.docker.version()
        .then(version => Number(version.Version.split(".")[0]) >= 23));
      if (!available) this.engineCacheProbe = null;
      return { ...config, buildCache: available };
    } catch (error) {
      this.engineCacheProbe = null;
      observeCaughtError(error, "adapters/runtime/docker");
      return { ...config, buildCache: false };
    }
  }

  private withBuildCacheLock<T>(work: () => Promise<T>): Promise<T> {
    return this.provisionLock ? this.provisionLock.run(work) :
      withKeyedMutex(`docker-build-cache:${this.transport.description}`, work);
  }

  private managedBuildCacheExecutor(): CommandExecutor | undefined {
    const target = this.connectionOptions?.transport;
    if (target !== "cloud" && target !== "ssh" && this.transport?.kind !== "cloud" && this.transport?.kind !== "ssh")
      return undefined;
    const executor = this.connectionOptions?.executor;
    if (!executor) {
      if (target === "cloud" || this.transport?.kind === "cloud")
        throw new AppError("The managed Cloud build executor is unavailable. Recover the Cloud space before retrying.",
          503, "CLOUD_BUILD_EXECUTOR_UNAVAILABLE");
      throw new AppError("Remote build protection requires the server's command connection. Reconnect this server before retrying.",
        503, "BUILD_METADATA_PROTECTION_UNAVAILABLE");
    }
    return executor;
  }

  private buildCacheHostExecutor(executor: CommandExecutor): Promise<BuildCacheFilesystem> {
    return this.connectionOptions?.transport === "ssh" || this.transport?.kind === "ssh"
      ? protectedBuildCacheHostExecutor(executor) : Promise.resolve(buildCacheFilesystem(executor));
  }

  /** Project teardown already owns admission and has removed its workloads.
   * Build state is disposable independently of application-volume retention. */
  async cleanupProject(projectId: string, _options?: { wipeVolumes?: boolean }): Promise<void> {
    await this.clearManagedProjectBuildCache(projectId);
  }

  protected async clearManagedProjectBuildCache(projectId: string): Promise<void> {
    const executor = this.managedBuildCacheExecutor();
    if (!executor) return;
    await this.buildCacheHostExecutor(executor);
    await this.withBuildCacheLock(async () => {
      // An idle BuildKit container still pins its state volume. Teardown owns
      // project admission; stop its worker only after durable commands drain,
      // under the same host lock used to bootstrap it.
      await this.assertBuildCacheCommandsStopped(projectId);
      await removeProjectBuildKitWorker(executor, projectId);
      await this.pruneManagedBuildState(executor, { projectId });
    });
  }

  private async pruneManagedBuildState(executor: CommandExecutor, options: { projectId?: string; keepBytes?: number; measurementTimeoutMs?: number } = {}) {
    // Docker/exec replies can precede their durable exit acknowledgements.
    // Otherwise teardown mistakes its own finished inspection/removal commands
    // for a live build, even when no cache volume exists.
    await currentManagedCommandTracking()?.flush();
    const protection = await this.connectionOptions?.buildCacheProtection?.();
    return pruneManagedBuildCaches(this.docker, await this.buildCacheHostExecutor(executor), { ...options,
      protectedProjectIds: new Set(protection?.projectIds), protectAll: protection?.all,
      configuredBudgetBytes: await this.configuredBuildCacheBudget() });
  }

  /** The project worker's BuildKit GC policy, using this server's budget. */
  private async buildWorkerCacheConfig(storage: BuildStorage): Promise<string> {
    return buildKitCacheConfig(storage, await this.configuredBuildCacheBudget());
  }

  /** Routine cache accounting belongs to the scheduled sweep. Only storage
   * pressure justifies walking idle caches on the deployment path.
   * Called under the same host lock as worker creation and cache collection. */
  private async checkManagedBuildStorage(executor: CommandExecutor, log?: BuildLogger): Promise<BuildStorage> {
    const host = await this.buildCacheHostExecutor(executor);
    let storage = parseBuildStorage(await host.readStorage());
    if (storage.freeBytes < Math.ceil(storage.totalBytes * BUILD_STORAGE_GC_FREE_FRACTION) || storage.freeInodes === 0) {
      const cleaned = await this.pruneManagedBuildState(executor);
      if (cleaned.spaceReclaimed) log?.log(`Build cache cleanup reclaimed ${cleaned.spaceReclaimed} bytes.\n`);
      storage = parseBuildStorage(await host.readStorage());
    }
    assertBuildStorage(storage);
    return storage;
  }

  /** A failed settings read falls back to the automatic budget rather than failing a build. */
  private async configuredBuildCacheBudget(): Promise<number | null> {
    try {
      return (await this.connectionOptions?.buildCacheBudgetBytes?.()) ?? null;
    } catch (error) {
      observeCaughtError(error, "adapters/runtime/docker");
      return null;
    }
  }

  private async assertBuildCacheCommandsStopped(projectId: string): Promise<void> {
    await currentManagedCommandTracking()?.flush();
    const protection = await this.connectionOptions?.buildCacheProtection?.();
    if (protection?.all || protection?.projectIds.includes(projectId))
      throw new AppError("A build command has not confirmed exit. Recover it before starting or completing this build.",
        503, "CLOUD_COMMAND_EXIT_UNCONFIRMED");
  }

  private async retainNativeBuildCache(log: BuildLogger): Promise<void> {
    // The trusted SSH path uses the daemon's native BuildKit GC, like `docker
    // compose build`. Managed project-cache collection must not run per image
    // or evict unrelated native records after a successful deployment.
    if (this.nativeBuildPolicy()) return;
    if (!this._docker?.modem) return;
    try {
      await this.pruneBuildCache({ all: true, keepStorageBytes: DEFAULT_BUILD_CACHE_KEEP_BYTES });
    } catch (error) {
      observeCaughtError(error, "adapters/runtime/docker");
      log.log(`Build-cache cleanup deferred: ${safeErrorMessage(error)}\n`, "warn");
    }
  }

  private async remoteBuildKitAvailable(): Promise<boolean> {
    const executor = this.connectionOptions?.executor;
    if (!executor) return false;

    const probe = (this.buildKitProbe ??= executor
      // A SENTINEL, not a pattern match on the version banner: a false positive here
      // is FATAL (BuildKit requested without buildx hard-errors), so the answer has
      // to come from the exit code and nothing else. A login shell that prints a
      // banner, or a `docker` wrapper's help text, must not read as "buildx".
      // `|| true` keeps a missing plugin off the error path — docker exits non-zero
      // for an unknown subcommand and an SshExecutor rejects on that.
      .exec("docker buildx version >/dev/null 2>&1 && echo OPENSHIP_BUILDKIT_OK || true")
      .then((out) => out.split(/\r?\n/).some((line) => line.trim() === "OPENSHIP_BUILDKIT_OK"))
      .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return false; }));

    const available = await probe;
    // Only a POSITIVE answer is memoized. A transient SSH failure that answered
    // "false" must not permanently reject every later build on this adapter —
    // that is the probe-memo-poison shape this repo has been bitten by before.
    if (!available) this.buildKitProbe = null;
    return available;
  }

  private nativeBuildPolicy(): boolean {
    return this.connectionOptions?.nativeBuilds === true && this.transport.kind === "ssh";
  }

  private usesNativeBuild(config: BuildConfig): boolean {
    return this.nativeBuildPolicy() &&
      Object.keys(dockerBuildResourceLimits(config.resources)).length === 0;
  }

  private nativeBuildHostProbe: Promise<void> | null = null;

  private nativeDockerHost(): string {
    return `unix://${this.connectionOptions?.dockerSocketPath ?? "/var/run/docker.sock"}`;
  }

  private async assertNativeBuildHost(): Promise<void> {
    try {
      await (this.nativeBuildHostProbe ??= (async () => {
        const [hostId, daemon] = await Promise.all([
          this.connectionOptions!.executor!.exec(
            `DOCKER_HOST=${sq(this.nativeDockerHost())} docker info --format '{{.ID}}'`, { timeout: 5_000 }),
          this.docker.info(),
        ]);
        if (!daemon.ID || hostId.trim() !== daemon.ID) throw new AppError(
          "The native build command and deployment connection do not address the same Docker daemon. Check the server's Docker socket configuration.",
          503, "BUILD_DAEMON_MISMATCH",
        );
      })());
    } catch (error) {
      this.nativeBuildHostProbe = null;
      throw error;
    }
  }

  /** Bound concurrency by the actual deployment host, never the API machine.
   * Leave memory for its running applications; unavailable measurements stay serial. */
  private async batchBuildConcurrency(config: BuildConfig, count: number): Promise<number> {
    const executor = this.connectionOptions?.executor;
    if (count < 2 || !executor || !this._docker?.info) return 1;
    try {
      const [host, daemon] = await withTimeout(Promise.all([
        readServerStats(executor), this.docker.info(),
      ]), 5_000, "Build host measurement timed out");
      if (!daemon.NCPU || !daemon.MemTotal ||
        Math.abs(host.memTotal - daemon.MemTotal) > daemon.MemTotal * 0.05) return 1;
      const memory = Math.min(host.memAvail / 1024 ** 2,
        config.resources.memoryMb || Number.POSITIVE_INFINITY);
      const cpu = Math.min(daemon.NCPU * Math.max(0, 1 - host.cpu / 100),
        config.resources.cpuCores || Number.POSITIVE_INFINITY);
      return Math.max(1, Math.min(count, 4, Math.ceil(cpu), Math.floor((memory - 512) / 2048)));
    } catch (error) {
      observeCaughtError(error, "adapters/runtime/docker");
      return 1;
    }
  }

  private async startProtectedBuildWorker(config: BuildConfig, log: BuildLogger, signal?: AbortSignal): Promise<void> {
    const executor = this.connectionOptions!.executor!;
    const cacheHost = await this.buildCacheHostExecutor(executor);
    const buildWorker = projectBuildKitWorker(config.projectId);
    const builderName = buildWorker.builderName;
    const limits = dockerBuildResourceLimits(config.resources);
    const driverOptions = [
      ...PROTECTED_BUILDKIT_DRIVER_OPTIONS,
      ...(limits.memory ? [`memory=${limits.memory}`, `memory-swap=${limits.memory}`] : []),
      ...(limits.cpuquota ? [`cpu-quota=${limits.cpuquota}`, `cpu-period=${limits.cpuperiod}`] : []),
    ].map(option => `--driver-opt ${sq(option)}`).join(" ");
    await this.withBuildCacheLock(async () => {
      signal?.throwIfAborted();
      await removeProjectBuildKitWorker(executor, config.projectId);
      await this.assertBuildCacheCommandsStopped(config.projectId);
      const storage = await this.checkManagedBuildStorage(executor, log);
      const reused = await ensureProjectBuildCache(this.docker, config.projectId);
      const configPath = `/tmp/openship-buildkit-${randomUUID()}.toml`;
      try {
        const workerImage = await prepareProtectedBuildKitImage(executor,
          image => this.prepareDeploymentImage(image, { logger: log }), log.callback);
        await executor.writeFile(configPath, await this.buildWorkerCacheConfig(storage));
        try {
          await executor.exec(`docker buildx create --name ${sq(builderName)} --node ${sq(buildWorker.nodeName)} --driver docker-container ${driverOptions} --driver-opt ${sq(`image=${workerImage}`)} --buildkitd-flags ${sq("--oci-worker-net=bridge")} --buildkitd-config ${sq(configPath)} --bootstrap`, { timeout: 120_000 });
        } catch (cause) {
          throw Object.assign(new AppError("The protected build worker could not start. Check rootful Linux Docker and IPv4/IPv6 packet-filter support; no repository build commands ran.",
            503, "BUILD_METADATA_PROTECTION_UNAVAILABLE"), { cause });
        }
        if (this.transport.kind !== "cloud") await recordComponentImage(executor, "buildkit", buildWorker.containerName);
        await touchProjectBuildCache(cacheHost, config.projectId);
        log.log("Build metadata protection is active inside the project worker.\n");
        log.log(reused ? "Persistent build cache restored.\n" : "Starting a new persistent build cache.\n");
      } finally {
        await executor.exec(`rm -f -- ${sq(configPath)}`);
      }
    });
  }

  private async cleanupProtectedBuildWorker(projectId: string): Promise<void> {
    const executor = this.connectionOptions!.executor!;
    // Cancellation may terminate the shell before its EXIT trap. Reconcile the
    // same project worker without the aborted signal, then retain its cache.
    await removeProjectBuildKitWorker(executor, projectId);
    await this.assertBuildCacheCommandsStopped(projectId);
    await this.withBuildCacheLock(async () => {
      await this.checkManagedBuildStorage(executor);
    });
  }

  /**
   * Run the protected project BuildKit worker on the remote host against an already-transferred
   * context dir. One image; `dockerfileName` selects which Dockerfile to use (so N
   * services can build from one transferred tree) and is relative to
   * `remoteBuildDir` — the build CONTEXT, which for a compose service is its own
   * `build:` directory inside that tree, not the tree root (#634).
   */
  private async pinBuildBaseImages(
    config: BuildConfig,
    contextDir: string,
    dockerfileName: string,
    log: BuildLogger,
    signal?: AbortSignal,
    executor?: CommandExecutor,
  ): Promise<{ baseImages?: BaseImageReceipt[]; restore: () => Promise<void> }> {
    const unknown = { restore: async () => {} };
    // An advisory receipt must not turn an ordinary cached build into a registry
    // update, or eagerly pull bases from stages the builder would never execute.
    // The receipt scanner covers the whole Dockerfile. With a named target,
    // only Docker knows which stages contributed to this particular image.
    if (!shouldPinDockerfileBaseImages(config)) return unknown;
    const path = `${contextDir}/${dockerfileName}`;
    let selected: { original: string; pinned: Awaited<ReturnType<typeof pinDockerfileBaseImages>> } | undefined;
    try {
      // Share one small budget across the whole optional observation. The build's
      // own --pull remains authoritative when metadata is slow or unavailable.
      // Keep writes outside the timed promise: a late lookup may not rewrite a
      // Dockerfile after the builder has already started reading its context.
      const deadline = Date.now() + 5_000;
      selected = await withTimeout((async () => {
        signal?.throwIfAborted();
        let original: string;
        if (executor) {
          original = await executor.exec(`python3 - ${sq(contextDir)} ${sq(path)} <<'OPENSHIP_BASES_PY'
import os, sys
root, path = sys.argv[1:]
if not os.path.islink(path) and os.path.commonpath([os.path.realpath(root), os.path.realpath(path)]) == os.path.realpath(root):
    with open(path, 'rb') as source:
        data = source.read(1048577)
    if len(data) <= 1048576:
        print(data.decode('utf-8'), end='')
OPENSHIP_BASES_PY`, { timeout: 5_000 });
        } else {
          const fs = await import("node:fs/promises");
          const [stat, real, root] = await Promise.all([fs.lstat(path), fs.realpath(path), fs.realpath(contextDir)]);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576 || !real.startsWith(`${root}/`)) return;
          original = await fs.readFile(path, "utf8");
        }
        const pinned = await pinDockerfileBaseImages(original, async ref => {
          signal?.throwIfAborted();
          if (Date.now() >= deadline) throw new Error("Base-image observation timed out");
          if (executor) return (await executor.exec(
            `docker buildx imagetools inspect ${sq(ref)} --format '{{.Manifest.Digest}}'`,
            { timeout: Math.max(1, deadline - Date.now()) },
          )).trim();
          const image = await this.prepareDeploymentImage(ref, { force: true, signal, logger: log });
          return image.registryDigest?.split("@")[1];
        }, signal);
        return { original, pinned };
      })(), 5_000, "Base-image observation timed out");
    } catch {
      // diagnostics-ignore: optional base-image capture leaves an explicitly unknown baseline; update pull failures surface from the actual builder.
      signal?.throwIfAborted();
      return unknown;
    }
    signal?.throwIfAborted();
    if (!selected?.pinned.baseImages) return unknown;
    const { original, pinned } = selected;
    if (pinned.dockerfile === original) return { ...unknown, baseImages: pinned.baseImages };
    const write = async (contents: string) => {
      if (executor) await executor.writeFile(path, contents);
      else await (await import("node:fs/promises")).writeFile(path, contents);
    };
    // Unlike a missing receipt, a failed write can leave a partial Dockerfile.
    // Stop before the builder instead of silently building those unknown bytes.
    await write(pinned.dockerfile);
    return { baseImages: pinned.baseImages, restore: () => write(original) };
  }

  private async buildImageOnRemote(
    config: BuildConfig,
    remoteBuildDir: string,
    dockerfileName: string,
    tag: string,
    log: BuildLogger,
    opts?: { signal?: AbortSignal; requiresBuildKit?: boolean; usesRepositoryDockerfile?: boolean; sharedWorker?: boolean },
  ): Promise<BaseImageReceipt[] | undefined> {
    const pin = await this.pinBuildBaseImages(config, remoteBuildDir, dockerfileName, log, opts?.signal, this.connectionOptions?.executor);
    try {
      await this.runRemoteImageBuild(config, remoteBuildDir, dockerfileName, tag, log, opts);
      return pin.baseImages;
    } finally {
      await pin.restore();
    }
  }

  private async runRemoteImageBuild(
    config: BuildConfig,
    remoteBuildDir: string,
    dockerfileName: string,
    tag: string,
    log: BuildLogger,
    opts?: { signal?: AbortSignal; requiresBuildKit?: boolean; usesRepositoryDockerfile?: boolean; sharedWorker?: boolean },
  ): Promise<void> {
    const signal = opts?.signal;
    const executor = this.connectionOptions?.executor;
    if (!executor) throw new Error("SSH build path requires an executor on connectionOptions");
    const secrets = opts?.usesRepositoryDockerfile === false ? dockerBuildSecrets(config) : new Map<string, string>();

    // Compose the docker build command. Quoting matters - buildargs and labels
    // can contain `=` and spaces.
    const resolvedBuildArgs = resolveDockerBuildArgs(config, opts?.usesRepositoryDockerfile !== false);
    const buildArgs = Object.entries(resolvedBuildArgs)
      .map(([k, v]) => `--build-arg ${sq(`${k}=${v}`)}`)
      .join(" ");
    const labelArgs = Object.entries(
      this.labels({ projectId: config.projectId, sessionId: config.sessionId }),
    )
      .map(([k, v]) => `--label ${sq(`${k}=${v}`)}`)
      .join(" ");
    const dockerfileFlag =
      dockerfileName && dockerfileName !== "Dockerfile" ? ` -f ${sq(dockerfileName)}` : "";
    const targetFlag = config.buildTarget ? ` --target ${sq(config.buildTarget)}` : "";
    const pullFlag = config.refreshBaseImages ? " --pull" : "";

    if (!await this.remoteBuildKitAvailable())
      throw new AppError(
        "Remote builds require Docker Buildx and the protected Openship BuildKit worker. Install Buildx on this server before retrying; no repository build commands ran.",
        503,
        "BUILD_METADATA_PROTECTION_UNAVAILABLE",
      );
    const native = this.usesNativeBuild(config);
    if (native) await this.assertNativeBuildHost();
    else {
      await requireProtectedBuildHost(executor);
      await this.buildCacheHostExecutor(executor);
    }
    const limits = dockerBuildResourceLimits(config.resources);
    const worker = projectBuildKitWorker(config.projectId);
    const removeBuilder = native || opts?.sharedWorker
      ? ":" : `docker buildx rm --force --keep-state ${sq(worker.builderName)}`;
    const software = native ? { args: "", unavailable: false } :
      await readSoftwareCache(executor, `${remoteBuildDir}/${dockerfileName || "Dockerfile"}`, signal,
        this.connectionOptions?.softwareCacheRoot);
    if (software.args) log.log("Shared public build images are available; private build cache remains project-owned.\n");
    else if (software.unavailable) log.log("Shared base images are unavailable on this server; uncached image layers will download from the registry. Project build cache remains enabled.\n", "warn");
    const buildCmd = (secretFlags: string, secretCleanup: string) => [
      ...(native ? [`export DOCKER_HOST=${sq(this.nativeDockerHost())}`] : []),
      "set -e",
      `trap ${sq(`${removeBuilder} >/dev/null 2>&1 || true; ${secretCleanup || ":"}`)} EXIT HUP INT TERM`,
      `cd ${sq(remoteBuildDir)}`,
      // Update runs refresh FROMs; ordinary builds retain local-only base support.
      // Cache substitutions above are independently validated against the registry.
      // The exporter loads into Docker on this same host. Favor gzip speed over
      // archive size without changing image compatibility or recompressing bases.
      `docker buildx build --builder ${sq(native ? "default" : worker.builderName)}${pullFlag}${native ? "" : " --output type=docker,compression=gzip,compression-level=1"} --progress=plain${software.args} -t ${sq(tag)}${dockerfileFlag}${targetFlag} ${labelArgs} ${buildArgs} ${secretFlags} .`,
    ].join("\n");
    log.log(native
      ? "Builder: native Docker BuildKit (trusted host; image stays in the deployment engine)."
      : "Builder: protected BuildKit (Docker Buildx)");
    log.log(Object.keys(limits).length > 0
      ? `Build worker limited to ${describeResourceLimits(config.resources)}.\n`
      : "Build worker uses the server's resources without additional CPU or memory limits.\n");

    log.log(
      `Running Docker build on remote (${Object.keys(resolvedBuildArgs).length} build argument${Object.keys(resolvedBuildArgs).length === 1 ? "" : "s"}; values hidden).`,
    );
    log.log("─── docker build output ───");
    this.emitDockerStep(
      log,
      "install",
      "running",
      "Running install inside container (docker build)",
    );

    const diagnosticContext: DockerBuildDiagnosticContext = {
      configuredMemoryMb: config.resources.memoryMb,
      memoryLimitApplied: Boolean(limits.memory),
    };
    const commandAbort = new AbortController();
    const forwardCancellation = () => commandAbort.abort(signal?.reason);
    if (signal?.aborted) forwardCancellation();
    else signal?.addEventListener("abort", forwardCancellation, { once: true });

    let timeoutError: Error | null = null;
    let streamedFailureHint: string | null = null;
    const timeoutMs = getDockerBuildIdleTimeoutMs();
    const idleMonitor = startDockerBuildIdleMonitor({
      timeoutMs,
      onIdle: (idleMs) => {
        log.log(`Still building... (no output for ${Math.floor(idleMs / 60_000)}m)`);
      },
      onTimeout: () => {
        timeoutError = dockerBuildIdleTimeoutError(timeoutMs, diagnosticContext);
        commandAbort.abort(timeoutError);
      },
    });

    let code: number | null = null;
    let execError: unknown = null;
    try {
      if (!native && !opts?.sharedWorker) await this.startProtectedBuildWorker(config, log, signal);
      signal?.throwIfAborted();
      const result = await withDockerBuildSecrets(executor, secrets, (secretFlags, cleanup) => executor.streamExec(
        buildCmd(secretFlags, cleanup),
        (entry) => {
          idleMonitor.progress();
          const output = log.observeBuildOutput(
            entry.rawData ? Buffer.from(entry.rawData, "base64") : entry.message,
            entry.level,
          );
          streamedFailureHint = chooseDockerBuildFailureHint(
            streamedFailureHint,
            this.extractBuildFailureHint(output, diagnosticContext),
          );
          // Keep raw terminal bytes: an executor chunk is not a complete line.
          // Dropping rawData makes live/replayed logs insert a newline per chunk.
          log.callback(entry);
        },
        { signal: commandAbort.signal },
      ));
      code = result.code;
    } catch (error) {
      observeCaughtError(new Error(log.errorMessage(error)), "adapters/runtime/docker");
      execError = error;
    } finally {
      idleMonitor.stop();
      signal?.removeEventListener("abort", forwardCancellation);
      if (!opts?.sharedWorker) {
        if (native) await this.retainNativeBuildCache(log);
        else await this.cleanupProtectedBuildWorker(config.projectId);
      }
    }

    log.log("─── end docker build output ───");
    // SshExecutor intentionally resolves an aborted stream so browser log
    // teardown is not reported as a transport failure. A deployment cancel is
    // different: surface it as a cancelled BuildResult instead of continuing
    // through image verification and deploy.
    if (timeoutError) {
      throw timeoutError;
    }
    if (signal?.aborted) {
      throw new BuildCancelledError();
    }
    if (execError) {
      throw execError;
    }
    if (code === null) {
      throw new Error("docker build ended without an exit code");
    }
    if (code !== 0) {
      throw new Error(dockerBuildExitMessage(code, streamedFailureHint, diagnosticContext));
    }
    this.emitDockerStep(log, "install", "completed", "Image build finished");
  }

  /**
   * Clone the repo directly ON the remote host into `remoteContextDir` — the
   * clone-on-server alternative to transferBuildContext (which clones on the
   * orchestrator and rsyncs the tree). Runs `git clone` in a remote host shell,
   * mirroring the bare runtime (build-pipeline.ts): the credential-helper relay
   * (`config.gitCredentialHelperPath` — plain URL, nothing persisted) when set,
   * else `injectGitToken(...)`. Strips `.git` so it never ships into the image.
   */
  protected async cloneSourceOnRemote(
    config: BuildConfig,
    remoteContextDir: string,
    log: BuildLogger,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const executor = this.connectionOptions?.executor;
    if (!executor) throw new Error("Clone-on-server requires an SSH executor on connectionOptions");

    if (config.inlineSourceFiles || config.sourceTransfer) {
      const { prepareRemoteSource } = await import("./remote-source");
      await executor.mkdir(remoteContextDir);
      await prepareRemoteSource({ executor }, config, remoteContextDir, log);
      signal?.throwIfAborted();
      return;
    }
    const useHelper = !!config.gitCredentialHelperPath;

    // Prefer a direct GitHub tarball download on the server (no git, no history,
    // no context transfer) when we can authenticate without the relay. HTTPS-
    // only — skipped for the relay AND for SSH key auth. Ambient auth is also
    // skipped: the credential lives in the host's git config, which curl can't
    // consult, so a private repo would 404 (a public one succeeds via the clone
    // path just as cheaply). Falls through to git clone on ANY failure.
    if (!useHelper && !config.gitSsh && !config.gitAmbient && !config.gitTokenIdentity) {
      const ref = config.commitSha || config.branch;
      const tarUrl = githubTarballUrl(config.repoUrl, ref);
      if (tarUrl) {
        try {
          log.log(`Fetching ${config.repoUrl} tarball on the server → ${remoteContextDir}...\n`);
          await downloadTarballOnRemote(executor, {
            url: tarUrl,
            token: config.gitToken,
            destDir: remoteContextDir,
            onLog: (entry) => log.log(entry.message, parseLogLevel(entry.message)),
            signal,
          });
          // Check for submodules. If present, the tarball is missing submodule contents.
          const hasSubmodules = await executor
            .exec(`test -f ${sq(`${remoteContextDir}/.gitmodules`)}`)
            .then(
              () => true,
              () => { /* diagnostics-ignore: A nonzero file/commit presence probe selects the existing fetch fallback; actual fetch failures are reported. */ return false; },
            );
          if (hasSubmodules) {
            throw new Error("Repository contains submodules; tarball download is insufficient");
          }
          // A tarball has no .git, but strip defensively in case a repo tracks one.
          await executor.exec(`rm -rf ${sq(`${remoteContextDir}/.git`)}`).catch((diagnosticFailure) => {
            observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          });
          signal?.throwIfAborted();
          return;
        } catch (err) {
          observeCaughtError(err, "adapters/runtime/docker");
          // A cancelled download must not start a fresh git clone.
          signal?.throwIfAborted();
          log.log(
            `Tarball download failed (${safeErrorMessage(err)}); falling back to git clone.\n`,
            "warn",
          );
        }
      }
    }

    // SSH mode (per-server key / deploy key): write the 0600 key + known_hosts
    // on the remote out of band (executor.writeFile — never echoed) and clone
    // over git@github.com. Cleaned up in the finally below.
    let sshMaterial: GitSshMaterial | undefined;
    if (config.gitSsh) {
      sshMaterial = await materializeGitSsh(
        shellGitSshWriter({
          exec: (cmd) => executor.exec(cmd),
          writeSecret: (path, content) => executor.writeFile(path, content),
        }),
        `${remoteContextDir}.gitssh`,
        config.gitSsh,
      );
    }

    // Centralized clone assembly (token / relay / ssh / ambient) — see git-clone.ts.
    const gitInvocation = assembleGitClone({
      repoUrl: config.repoUrl,
      gitToken: config.gitToken,
      gitTokenIdentity: config.gitTokenIdentity,
      gitTokenRepositories: config.gitTokenRepositories,
      gitCredentialHelperPath: config.gitCredentialHelperPath,
      ssh: sshMaterial,
      ambient: config.gitAmbient,
    });
    const { cloneUrl, credFlag: CRED } = gitInvocation;
    const dir = sq(remoteContextDir);

    const authLabel = config.gitSsh
      ? "ssh key"
      : useHelper
        ? "forwarded credentials"
        : config.gitAmbient
          ? `the server's own git credentials (${config.gitAmbient.via})`
          : "token";
    log.log(`Cloning ${config.repoUrl} on the server → ${remoteContextDir} (${authLabel})...\n`);
    const run = async (operation: "clone" | "fetch" | "checkout" | "submodule", cmd: string) => {
      signal?.throwIfAborted();
      const { code } = await executor.streamExec(cmd, (entry) =>
        log.log(entry.message, parseLogLevel(entry.message)),
        { signal },
      );
      signal?.throwIfAborted();
      if (code !== 0) throw new Error(`git ${operation} on server exited with code ${code}`);
    };

    try {
      signal?.throwIfAborted();
      await executor.exec(`rm -rf ${dir} && mkdir -p ${dir}`);
      if (config.commitSha) {
        // Clone and commit selection are deliberately separate. A network/auth
        // failure means no repository exists and must surface as-is; treating
        // every clone failure as a shallow-history miss produced the confusing
        // "not a git repository" follow-up seen in redeploy logs.
        await run(
          "clone",
          gitShellCommand(
            gitInvocation,
            `clone --progress --depth 50 --branch ${sq(config.branch)} ${sq(cloneUrl)} ${dir}`,
          ),
        );
        const commitPresent = await executor
          .exec(`cd ${dir} && git ${CRED} cat-file -e ${sq(`${config.commitSha}^{commit}`)}`)
          .then(
            () => true,
            () => { /* diagnostics-ignore: A nonzero file/commit presence probe selects the existing fetch fallback; actual fetch failures are reported. */ return false; },
          );
        if (!commitPresent) {
          const fetchArgs = exactCommitFetchArgs(config.commitSha);
          const fetched =
            !!fetchArgs &&
            (await run(
              "fetch",
              `cd ${dir} && ${gitShellCommand(gitInvocation, fetchArgs.join(" "))}`,
            ).then(
              () => true,
              () => {
                /* diagnostics-ignore: Not every Git host serves a commit by ID; full history is the existing fallback and reports its own failure. */
                signal?.throwIfAborted();
                return false;
              },
            ));
          if (!fetched) {
            log.log(
              `Commit ${config.commitSha} not in the shallow clone; unshallowing and retrying.\n`,
              "warn",
            );
            await run(
              "fetch",
              `cd ${dir} && ${gitShellCommand(gitInvocation, "fetch --progress --unshallow")}`,
            );
          }
        }
        await run(
          "checkout",
          `cd ${dir} && ${gitShellCommand(
            gitInvocation,
            `-c advice.detachedHead=false checkout ${sq(config.commitSha)}`,
          )}`,
        );
      } else {
        await run(
          "clone",
          gitShellCommand(
            gitInvocation,
            `clone --progress --depth 1 --branch ${sq(config.branch)} ${sq(cloneUrl)} ${dir}`,
          ),
        );
      }
      await run(
        "submodule",
        `cd ${dir} && ${gitShellCommand(gitInvocation, GIT_SUBMODULE_UPDATE_ARGS.join(" "))}`,
      );
      // Never ship .git into the build image. Submodules may create .git files/dirs within the tree.
      await executor.exec(`find ${sq(remoteContextDir)} -name .git -prune -exec rm -rf {} +`);
    } finally {
      await sshMaterial?.cleanup();
    }
  }

  /**
   * Resolve the Dockerfile for a build whose source lives on the REMOTE host
   * (clone-on-server). Mirrors resolveServiceDockerfile but probes the remote
   * tree with `test -f` instead of the local FS: a repository Dockerfile
   * candidate is used when present; otherwise a Dockerfile is generated locally
   * (pure fn) and written to the remote tree.
   *
   * Returns the build CONTEXT dir on the host plus the Dockerfile path relative to
   * it — the same pair {@link resolveServiceDockerfile} produces locally, because
   * these two resolvers are one behaviour with two probes and a narrowed context
   * learned by only one of them would leave #634 reproducible on this target.
   */
  private async resolveRemoteDockerfile(
    config: BuildConfig,
    remoteContextDir: string,
    generatedName: string,
    requireRepositoryDockerfile: boolean,
    log?: BuildLogger,
  ): Promise<{ remoteBuildDir: string; dockerfileName: string; usesRepositoryDockerfile: boolean }> {
    const executor = this.connectionOptions?.executor;
    if (!executor) throw new Error("Clone-on-server requires an SSH executor on connectionOptions");

    const contextSubdir = dockerBuildContextDirectory(config);
    const remoteBuildDir = contextSubdir
      ? `${remoteContextDir}/${contextSubdir}`
      : remoteContextDir;

    if (contextSubdir) {
      // The lexical `..` refusal happens in normalizeDockerRelativePath; this closes
      // the symlink hole the same way the local resolver does, since `cd`-ing into a
      // tracked `svc -> /etc` would hand host files to the build. `pwd -P` is the
      // shell's own realpath, so one exec answers "exists AND stays inside".
      const real = await executor
        .exec(`cd ${sq(remoteBuildDir)} 2>/dev/null && pwd -P || true`)
        .then((out) => out.trim())
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return ""; });
      const root = await executor
        .exec(`cd ${sq(remoteContextDir)} && pwd -P`)
        .then((out) => out.trim())
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return ""; });
      if (!real) {
        throw new Error(
          `Build context "${contextSubdir}" is not a directory in the cloned source. Check the service's build path.`,
        );
      }
      if (!root || (real !== root && !real.startsWith(`${root}/`))) {
        throw new Error(`Build context "${contextSubdir}" resolves outside the cloned source.`);
      }
    }

    const candidates = contextSubdir
      ? resolveContextDockerfileCandidates(contextSubdir, config.dockerfilePath)
      : resolveDockerfileCandidates(config.rootDirectory, config.dockerfilePath);

    for (const candidate of candidates) {
      const out = await executor
        .exec(`test -f ${sq(`${remoteBuildDir}/${candidate}`)} && echo yes || true`)
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return ""; });
      if (out.trim() === "yes") {
        if ((config.runtimeVersion != null || config.runtimeImageOverride)) {
          throw new Error("runtimeVersion and runtimeImage cannot change a repository Dockerfile. Remove these settings or configure the runtime in that Dockerfile.");
        }
        // Same non-silent fallback the local resolver makes: the context's plain
        // `Dockerfile` is the LAST candidate, so landing on it after an explicit
        // `dockerfile` was configured means we are building something other than what
        // was asked for. Warned in both resolvers or the two diverge on diagnostics.
        const explicit = normalizeDockerRelativePath(config.dockerfilePath);
        if (
          contextSubdir &&
          explicit &&
          candidate === "Dockerfile" &&
          explicit !== "Dockerfile" &&
          explicit !== `${contextSubdir}/Dockerfile`
        ) {
          log?.log(
            `Configured Dockerfile "${config.dockerfilePath}" was not found in build context "${contextSubdir}" — using ${contextSubdir}/Dockerfile instead.`,
            "warn",
          );
        }
        return { remoteBuildDir, dockerfileName: candidate, usesRepositoryDockerfile: true };
      }
    }

    // A generated recipe COPYs from the source root, so a narrowed context can
    // never satisfy it — refuse instead of writing a Dockerfile doomed to fail.
    if (contextSubdir) {
      throw new Error(
        missingContextDockerfileMessage(contextSubdir, config.dockerfilePath, {
          generatedRecipeRefused: !requireRepositoryDockerfile,
        }),
      );
    }

    if (requireRepositoryDockerfile) {
      const expected = config.dockerfilePath?.trim() || "Dockerfile";
      throw new Error(
        `No Dockerfile found in the cloned repo. Expected ${expected}${config.rootDirectory ? ` under ${config.rootDirectory}` : ""}.`,
      );
    }

    // Generate one locally (pure function of config) and ship just the file.
    await executor.writeFile(`${remoteContextDir}/${generatedName}`, generateDockerfile(config));
    if (config.buildCache) {
      const ignoreFile = `${remoteContextDir}/.dockerignore`;
      const marker = "OPENSHIP_IGNORE\n";
      const raw = await executor.exec(`if [ ! -L ${sq(ignoreFile)} ] && [ ! -d ${sq(ignoreFile)} ]; then printf 'OPENSHIP_IGNORE\\n'; if [ -f ${sq(ignoreFile)} ]; then cat ${sq(ignoreFile)}; fi; fi`);
      if (raw.startsWith(marker)) {
        const temporary = `${remoteContextDir}/.openship-dockerignore-${randomUUID()}`;
        try {
          await executor.writeFile(temporary, generatedBuildIgnore(raw.slice(marker.length)));
          await executor.exec(`mv -f -- ${sq(temporary)} ${sq(ignoreFile)}`);
        } finally { await executor.exec(`rm -f -- ${sq(temporary)}`); }
      }
    }
    return { remoteBuildDir, dockerfileName: generatedName, usesRepositoryDockerfile: false };
  }

  private async buildViaSshTarPipe(
    config: BuildConfig,
    buildContext: Awaited<ReturnType<typeof createDockerBuildContext>>,
    tag: string,
    log: BuildLogger,
    signal?: AbortSignal,
  ): Promise<BaseImageReceipt[] | undefined> {
    const remoteContextDir = `/tmp/openship-build-${config.sessionId}`;
    try {
      // The whole TREE is transferred (a narrowed context still needs its siblings
      // present for a compose batch); only the `docker build` cwd narrows.
      await this.transferBuildContext(buildContext.contextDir, remoteContextDir, log);
      return await this.buildImageOnRemote(
        config,
        buildContext.contextSubdir
          ? `${remoteContextDir}/${buildContext.contextSubdir}`
          : remoteContextDir,
        buildContext.dockerfileName,
        tag,
        log,
        { signal, requiresBuildKit: buildContext.requiresBuildKit, usesRepositoryDockerfile: buildContext.usesRepositoryDockerfile },
      );
    } finally {
      // Always clean up the remote context - even on failure. Don't await - if
      // cleanup fails we still want the build result.
      this.connectionOptions?.executor?.exec(`rm -rf ${sq(remoteContextDir)}`).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
      await buildContext.cleanup();
    }
  }

  /**
   * Pick the Engine-API builder for ONE dockerode build, for BOTH dockerode call
   * sites (single image and compose batch) — they are the same decision and a
   * builder learned by only one of them is the "two executors" trap all over again.
   *
   * Generated recipes require BuildKit secret mounts. Repository Dockerfiles
   * retain classic-builder compatibility unless their syntax needs BuildKit (#634).
   * The Engine API cannot enforce build CPU/memory caps under BuildKit, so a
   * generated build with explicit limits must use the protected worker instead.
   *
   * Through the ENGINE API (`version=2`), not by shelling out to `docker build`,
   * which is the first alternative that comes to mind and is not available: the API
   * image ships `openssh-client rsync git` and no docker CLI (apps/api/Dockerfile),
   * and the transport may be a TCP socket with no shell at the other end at all.
   * Nothing needs the buildx plugin either — BuildKit lives in the daemon.
   *
   * Remote builds use the existing protected BuildKit worker, which enforces
   * resource limits on the worker container rather than on the build API call.
   */
  private selectDockerodeBuilder(
    config: BuildConfig,
    requiresBuildKit: boolean,
    log: BuildLogger,
    requiresSecrets = false,
  ): { options: { version?: "2" }; trace?: BuildKitTraceDecoder } {
    const capped = Object.keys(dockerBuildResourceLimits(config.resources)).length > 0;
    if (!requiresBuildKit && (!config.buildTarget || capped)) {
      if (config.buildTarget) {
        log.log("Using the classic builder to enforce CPU/memory limits. Docker may process earlier stages before the selected target.\n");
      }
      return { options: {} };
    }

    log.log(requiresBuildKit
      ? "Dockerfile uses BuildKit-only syntax (RUN --mount, a syntax directive or a heredoc) — building with BuildKit."
      : "Building the selected Dockerfile stage and its dependencies with BuildKit.");
    if (capped) {
      if (requiresSecrets || config.buildTarget) throw new AppError(
        `${requiresSecrets ? "Secure generated Docker builds require" : "This Dockerfile requires"} BuildKit, but the Docker Engine API cannot enforce this build's CPU/memory limits. Build on an SSH server with the protected Openship BuildKit worker to retain those limits.`,
        422, requiresSecrets ? "BUILD_SECRET_RESOURCE_LIMITS_UNSUPPORTED" : "BUILD_TARGET_RESOURCE_LIMITS_UNSUPPORTED",
      );
      log.log(
        "Build CPU/memory limits are not enforced under BuildKit — this build runs uncapped.",
        "warn",
      );
    }

    return { options: { version: "2" }, trace: new BuildKitTraceDecoder() };
  }

  /**
   * Bind legacy-builder cleanup to the exact container id Docker announces in
   * this build's own progress stream. A 404 is an ordinary "already cleaned"
   * result; every other inspection failure remains inconclusive and therefore
   * can never authorize a kill.
   */
  private legacyBuildContainerTracker(
    expectedMemoryBytes: number | undefined,
    ownershipHost: string,
  ): LegacyBuildContainerTracker {
    return new LegacyBuildContainerTracker(
      {
        inspect: async (id) => {
          try {
            return await this.docker.getContainer(id).inspect();
          } catch (error) {
            if (isDockerNotFoundError(error)) return null;
            throw error;
          }
        },
        kill: async (id) => {
          await this.docker.getContainer(id).kill({ signal: "SIGKILL" });
        },
      },
      expectedMemoryBytes,
      ownershipHost,
    );
  }

  /**
   * Engine-API build path for local socket and TCP transports. Remote server
   * builds require an executor and the protected BuildKit worker instead.
   */
  private async buildViaDockerode(
    config: BuildConfig,
    buildContext: Pick<Awaited<ReturnType<typeof createDockerBuildContext>>,
      "buildContextDir" | "contextEntries" | "dockerfileName" | "ignoreContextPath" | "requiresBuildKit" | "usesRepositoryDockerfile" | "cleanup">,
    tag: string,
    log: BuildLogger,
    cancelSignal?: AbortSignal,
  ): Promise<BaseImageReceipt[] | undefined> {
    log.log(`Streaming build context to Docker daemon - image tag: ${tag}`);
    let pin: Awaited<ReturnType<DockerRuntime["pinBuildBaseImages"]>>;
    let builder: ReturnType<DockerRuntime["selectDockerodeBuilder"]>;
    let secrets: ReadonlyMap<string, string> | undefined;
    try {
      // Validate before opening an archive stream or allocating a builder.
      secrets = buildContext.usesRepositoryDockerfile ? undefined : dockerBuildSecrets(config);
      builder = this.selectDockerodeBuilder(config, buildContext.requiresBuildKit, log, !buildContext.usesRepositoryDockerfile);
      pin = await this.pinBuildBaseImages(config, buildContext.buildContextDir, buildContext.dockerfileName, log, cancelSignal);
    } catch (error) {
      await buildContext.cleanup();
      throw error;
    }

    const { body, abortSignal, abort, detachCancellation, takeError } = packBuildContext(
      buildContext.buildContextDir,
      buildContext.contextEntries,
      cancelSignal,
      buildContext.ignoreContextPath,
    );

    const buildLimits = dockerBuildResourceLimits(config.resources);
    const ownershipHost = builder.options.version !== "2" ? newBuildOwnershipHost() : null;
    const diagnosticContext: DockerBuildDiagnosticContext = {
      configuredMemoryMb: config.resources.memoryMb,
      // Engine API build limits work only with the classic builder. The
      // BuildKit selection above already logs that its build runs uncapped.
      memoryLimitApplied: builder.options.version !== "2" && buildLimits.memory !== undefined,
    };

    try {
      await this.retainNativeBuildCache(log);
      const stream = await buildDockerImage(this.docker, body, {
        t: tag,
        pull: config.refreshBaseImages === true,
        dockerfile: buildContext.dockerfileName,
        target: config.buildTarget,
        labels: this.labels({ projectId: config.projectId, sessionId: config.sessionId }),
        buildargs: resolveDockerBuildArgs(config, buildContext.usesRepositoryDockerfile),
        // Omitted entirely unless the project set a build cap — a self-hosted
        // build should be free to use the machine (a production build often
        // needs several GB). Opt-in only; see dockerBuildResourceLimits.
        ...buildLimits,
        ...(ownershipHost && { extrahosts: `${ownershipHost}:127.0.0.1` }),
        forcerm: true,
        ...builder.options,
        abortSignal,
      }, secrets);
      detachCancellation();

      log.log("Connected to Docker daemon. Build output follows:");
      await this.streamDockerodeBuild(stream, log, {
        trace: builder.trace,
        diagnosticContext,
        abortBuild: abort,
        cancelSignal,
        ...(ownershipHost && {
          legacyBuilder: { expectedMemoryBytes: buildLimits.memory, ownershipHost },
        }),
      });
      log.log("Docker daemon finished streaming build output. Finalizing image...\n");
    } catch (err) {
      observeCaughtError(new Error(log.errorMessage(err)), "adapters/runtime/docker");
      // A context-pack failure aborts the request, so the rejection here is the
      // abort, not the real cause — prefer the captured pack error.
      const contextErr = takeError();
      throw contextErr
        ? new Error(`Failed to read Docker build context: ${safeErrorMessage(contextErr)}`, {
            cause: contextErr,
          })
        : err;
    } finally {
      detachCancellation();
      // Clean up only AFTER the daemon has fully consumed the context. dockerode's
      // buildImage promise resolves as soon as the response starts, while tar-fs
      // may still be walking contextDir — deleting it here (the old `finally`
      // around buildImage alone) is exactly what raced the pack in #448.
      try {
        await pin.restore();
      } finally {
        await buildContext.cleanup();
      }
    }
    return pin.baseImages;
  }

  /**
   * Consume a dockerode build stream: stream progress to the log, enforce the
   * idle timeout + keepalive, and throw on a fatal build event. Shared by the
   * single-image dockerode path and the local batch build (buildImages).
   */
  private async streamDockerodeBuild(
    stream: NodeJS.ReadableStream,
    log: BuildLogger,
    options: DockerodeBuildStreamOptions = {},
  ): Promise<void> {
    let fatalBuildError: string | null = null;
    let streamedFailureHint: string | null = null;
    const timeoutMs = getDockerBuildIdleTimeoutMs();
    const diagnosticContext = options.diagnosticContext ?? {};
    const buildContainerTracker = options.legacyBuilder
      ? this.legacyBuildContainerTracker(
          options.legacyBuilder.expectedMemoryBytes,
          options.legacyBuilder.ownershipHost,
        )
      : null;
    let inactivityTimedOut = false;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let idleMonitor: ReturnType<typeof startDockerBuildIdleMonitor> | null = null;
        let cancellationTimer: ReturnType<typeof setTimeout> | null = null;

        const clearTimers = () => {
          idleMonitor?.stop();
          if (cancellationTimer) clearTimeout(cancellationTimer);
          options.cancelSignal?.removeEventListener("abort", requestCancellation);
        };

        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          clearTimers();
          (stream as any).destroy?.(error);
          reject(error);
        };

        const abortCancelledBuild = () => {
          if (settled) return;
          buildContainerTracker?.flush();
          if (buildContainerTracker) void buildContainerTracker.terminateActive();
          const error = new BuildCancelledError();
          fail(error);
          options.abortBuild?.(error);
        };

        const requestCancellation = () => {
          if (settled || cancellationTimer) return;
          idleMonitor?.stop();
          // A cancel can land after `Step ... : RUN` but just before Docker emits
          // `Running in <id>`. Keep only the response stream alive for this tiny
          // grace window so cleanup can identify the exact container; no new
          // build step is allowed to outlive the cancellation request.
          cancellationTimer = setTimeout(
            abortCancelledBuild,
            buildContainerTracker ? BUILD_CONTAINER_IDENTIFICATION_GRACE_MS : 0,
          );
          cancellationTimer.unref?.();
        };

        const succeed = () => {
          if (settled) return;
          if (options.cancelSignal?.aborted) {
            abortCancelledBuild();
            return;
          }
          settled = true;
          clearTimers();
          resolve();
        };

        idleMonitor = startDockerBuildIdleMonitor({
          timeoutMs,
          onIdle: (idleMs) => {
            log.log(`Still building... (no output for ${Math.floor(idleMs / 60_000)}m)`);
          },
          onTimeout: () => {
            const error = dockerBuildIdleTimeoutError(timeoutMs, diagnosticContext);
            // Start exact-container cleanup before closing the response. The
            // Engine API does not reliably stop a legacy build when its client
            // disconnects, so stream destruction alone can leave the compiler
            // consuming the host after OpenShip has already reported failure.
            inactivityTimedOut = true;
            if (buildContainerTracker) {
              void buildContainerTracker.terminateActive();
            }
            fail(error);
            options.abortBuild?.(error);
          },
        });

        if (options.cancelSignal?.aborted) requestCancellation();
        else options.cancelSignal?.addEventListener("abort", requestCancellation, { once: true });

        this.docker.modem.followProgress(
          stream,
          (err: Error | null) => {
            if (err) {
              fail(err);
              return;
            }
            succeed();
          },
          (event) => {
            idleMonitor?.progress();
            buildContainerTracker?.observe(event.stream);
            const diagnostics = this.handleBuildEvent(event, log, options.trace, diagnosticContext);
            fatalBuildError ??= diagnostics?.errorMessage ?? null;
            streamedFailureHint = chooseDockerBuildFailureHint(
              streamedFailureHint,
              diagnostics?.failureHint ?? null,
            );
          },
        );
      });
    } catch (error) {
      // Cancellation and transport failure can strand a legacy builder exactly
      // like an inactivity timeout. The same proof gate applies to all three.
      await stopTrackedBuildContainer(
        buildContainerTracker,
        log,
        inactivityTimedOut ? "timed-out" : "interrupted",
      );
      throw error;
    }

    // dockerode's followProgress may report a deliberately aborted response as
    // a clean EOF. The caller's signal is the source of truth, and the daemon
    // may still be running the intermediate container behind that closed stream.
    if (options.cancelSignal?.aborted) {
      await stopTrackedBuildContainer(buildContainerTracker, log, "interrupted");
      throw new BuildCancelledError();
    }

    if (fatalBuildError) {
      const hint = chooseDockerBuildFailureHint(
        this.extractBuildFailureHint(fatalBuildError, diagnosticContext) ?? fatalBuildError,
        streamedFailureHint,
      );
      throw new Error(
        hint && !hint.includes(fatalBuildError)
          ? `${hint}\n${fatalBuildError}`
          : (hint ?? fatalBuildError),
      );
    }
  }

  /**
   * Confirm a just-built image actually exists before handing its tag back
   * as the deploy artifact.
   *
   * For SSH-transport builds, verify over the SAME pooled SSH exec channel
   * the `docker build` command itself just ran on — not `this.docker`
   * (dockerode), which for SSH transport talks over a SEPARATE, independently
   * -tunneled streamlocal bridge connection (see docker-ssh-agent.ts). That
   * second connection has proven unreliable in practice: it can hang
   * indefinitely or report the image missing even though `docker images` on
   * the box confirms it built successfully seconds earlier. Reusing the
   * already-proven-live exec channel avoids standing up a second, flakier
   * connection just to ask a question the first connection already knows
   * the answer to.
   *
   * For local-socket/TCP transports there is no separate bridge — `this.docker`
   * talks directly to the daemon — so the original dockerode check is fine
   * and stays as the fallback.
   */
  private async verifyImageBuilt(tag: string): Promise<void> {
    const executor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;
    try {
      if (executor) {
        await executor.exec(`docker image inspect ${sq(tag)} >/dev/null`);
      } else {
        await this.docker.getImage(tag).inspect();
      }
    } catch (cause) {
      observeCaughtError(cause, "adapters/runtime/docker");
      throw new Error(`Docker build finished but the image ${tag} was not created`, { cause });
    }
  }

  private async managedCacheReceipt(tag: string, log: BuildLogger): Promise<string[] | undefined> {
    const summary = log.cacheSummary();
    if (summary) log.log(`${summary}\n`);
    try {
      const executor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;
      const labels = executor
        ? JSON.parse(await executor.exec(`docker image inspect --format '{{json .Config.Labels}}' ${sq(tag)}`))
        : (await this.docker.getImage(tag).inspect())?.Config?.Labels;
      const value = labels?.["io.openship.build-cache-targets"];
      const targets: unknown = value ? JSON.parse(value) : [];
      if (!Array.isArray(targets) || !targets.every(target => typeof target === "string" && target.startsWith("/"))) return;
      if (targets.length) log.log(`Managed build caches: ${targets.join(", ")}\n`);
      return targets.length ? targets : undefined;
    } catch (error) {
      observeCaughtError(error, "adapters/runtime/docker");
      log.log("Build cache verification is unavailable; manual cache mounts will be retained.\n", "warn");
      return;
    }
  }

  async build(config: BuildConfig, logger?: BuildLogger): Promise<BuildResult> {
    const log = logger ?? new BuildLogger();
    log.protectBuild(config);
    const startTime = Date.now();
    const tag = this.imageTag(config.slug, config.sessionId);
    const abort = registerDockerBuild(config.sessionId);
    const cancelled = (): BuildResult => {
      log.step("build", "failed", "Docker build cancelled");
      return {
        sessionId: config.sessionId,
        status: "cancelled",
        durationMs: Date.now() - startTime,
      };
    };

    try {
      if (abort.signal.aborted) return cancelled();
      log.log(`Build strategy: docker (${this.transport.description})\n`);

      // Ensure the host is provisioned for Docker, but avoid doing a second
      // SSH bridge handshake before the real build request. The build call
      // itself is the connectivity check and saves one full round-trip.
      try {
        await this.ensureDockerFeature(log);
      } catch (featureErr) {
        observeCaughtError(featureErr, "adapters/runtime/docker");
        throw new Error(this.formatDockerConnectivityError(featureErr));
      }

      config = await this.cachedBuildConfig(config);

      const sshExecutor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;

      // ── Clone-on-server path ───────────────────────────────────────────
      // Clone the repo ON the remote host and build there — no local clone and
      // no context transfer. Only for SSH server builds that opted in.
      if (sshExecutor && config.cloneOnServer) {
        const remoteContextDir = `/tmp/openship-build-${config.sessionId}`;
        let baseImages: BaseImageReceipt[] | undefined;
        try {
          this.emitDockerStep(log, "clone", "running", "Cloning source on the server...");
          await this.cloneSourceOnRemote(config, remoteContextDir, log, abort.signal);
          if (abort.signal.aborted) throw new BuildCancelledError();
          this.emitDockerStep(log, "clone", "completed", "Source cloned on the server");
          const { remoteBuildDir, dockerfileName, usesRepositoryDockerfile } = await this.resolveRemoteDockerfile(
            config,
            remoteContextDir,
            "Dockerfile.openship",
            config.stack === "docker",
            log,
          );
          baseImages = await this.buildImageOnRemote(config, remoteBuildDir, dockerfileName, tag, log, {
            signal: abort.signal, usesRepositoryDockerfile,
          });
        } finally {
          await sshExecutor.exec(`rm -rf ${sq(remoteContextDir)}`, { timeout: 10_000 }).catch((diagnosticFailure) => {
            observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
            /* best effort */
          });
        }

        // Same last gate as the transferred-context path below: a cancel that lands
        // after the build command finished must not hand back a deployable image.
        if (abort.signal.aborted) return cancelled();
        await this.verifyImageBuilt(tag);
        log.log(`Image ${tag} is ready.\n`);
        log.step("build", "completed", `Finalizing image ${tag}`);
        return {
          sessionId: config.sessionId,
          status: "deploying",
          imageRef: tag,
          durationMs: Date.now() - startTime,
          managedCacheTargets: await this.managedCacheReceipt(tag, log),
          ...(baseImages && { baseImages }),
        };
      }

      this.emitDockerStep(log, "clone", "running", "Preparing Docker build context...");

      const buildContext = await createDockerBuildContext(config, {
        requireRepositoryDockerfile: config.stack === "docker",
        onLog: log.callback,
      });
      if (abort.signal.aborted) throw new BuildCancelledError();

      // Report the size of the context so users know what they're paying
      // for over the SSH wire. Failure here is non-fatal - the build can
      // still proceed if we couldn't `du`.
      try {
        const sizeBytes = await this.estimateContextSize(buildContext.contextDir);
        const sizeMB = (sizeBytes / 1024 / 1024).toFixed(1);
        this.emitDockerStep(log, "clone", "completed", `Docker build context ready (${sizeMB} MB)`);
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        this.emitDockerStep(log, "clone", "completed", "Docker build context ready");
      }

      if (buildContext.contextSubdir) {
        // #634: when the context was the clone root but the Dockerfile lived under a
        // subdir, nothing in the log said so — and a failing COPY looked like a
        // missing file. Name the context whenever it is not the source root.
        log.log(`Using Docker build context: ${buildContext.contextSubdir}`);
      } else if (buildContext.rootDirectory) {
        log.log(`Using Docker build root: ${buildContext.rootDirectory}`);
      }

      if (buildContext.usesRepositoryDockerfile) {
        this.emitDockerStep(
          log,
          "install",
          "skipped",
          "Repository Dockerfile owns dependency installation",
        );
        this.emitDockerStep(
          log,
          "build",
          "running",
          "Building image from repository Dockerfile...",
        );
      }

      if (!buildContext.usesRepositoryDockerfile && !config.installCommand) {
        this.emitDockerStep(log, "install", "skipped", "No install command configured");
      }
      if (!buildContext.usesRepositoryDockerfile && !config.buildCommand) {
        this.emitDockerStep(log, "build", "skipped", "No build command configured");
      }

      let baseImages: BaseImageReceipt[] | undefined;
      if (sshExecutor) {
        // ── Fast SSH path ──────────────────────────────────────────────
        // Bypass dockerode for the upload - it tars and POSTs the context
        // as one HTTP body through SSH-tunneled-HTTP, which is ~1-2 MB/s.
        // Instead: use the same tar-over-SSH pipe bare deploys use (with
        // per-3s `~X% · Y MB sent · Z MB/s` progress), then run native
        // `docker build` on the remote so its real stdout/stderr streams
        // back uninterpreted.
        baseImages = await this.buildViaSshTarPipe(config, buildContext, tag, log, abort.signal);
      } else {
        // ── Dockerode path (local socket, TCP, or SSH without executor) ─
        baseImages = await this.buildViaDockerode(config, buildContext, tag, log, abort.signal);
      }

      // Last gate before the image counts as deployable. Cancelling mid-build is
      // best-effort on every path — an abort that lands after the daemon finished
      // still leaves a usable image here — so without this check a cancel would
      // return "deploying", and the pipeline (which stops ONLY on "cancelled" and
      // re-writes the row to "deploying" without checking for a terminal state)
      // would deploy the deployment the user just cancelled.
      if (abort.signal.aborted) return cancelled();

      await this.verifyImageBuilt(tag);

      log.log(`Image ${tag} is ready.\n`);
      log.log(`[build] ✓ Image ${tag} ready`);
      log.step("build", "completed", `Finalizing image ${tag}`);
      const durationMs = Date.now() - startTime;
      return { sessionId: config.sessionId, status: "deploying", imageRef: tag, durationMs, managedCacheTargets: await this.managedCacheReceipt(tag, log), ...(baseImages && { baseImages }) };
    } catch (err) {
      observeCaughtError(new Error(log.errorMessage(err)), "adapters/runtime/docker");
      if (abort.signal.aborted || err instanceof BuildCancelledError) return cancelled();
      const msg = log.errorMessage(err);
      log.step("build", "failed", `Docker build failed: ${msg}`);
      return {
        sessionId: config.sessionId,
        status: "failed",
        durationMs: Date.now() - startTime,
        errorMessage: `Docker build failed: ${msg}`,
        errorCause: err,
      };
    } finally {
      log.flush();
      releaseDockerBuild(config.sessionId, abort);
    }
  }

  /**
   * Acquire a registry image without ever treating it as a Dockerfile builder.
   *
   * The returned digest is preferred over the requested tag so a later deploy
   * runs exactly the bytes acquired here even if a mutable tag moves between
   * prepare and deploy. The image is deliberately non-owned: it came from a
   * registry and may be shared by unrelated containers on the target daemon, so
   * deployment cleanup must never remove it as if Openship had built it.
   */
  async prepareImage(config: ImageArtifactConfig, logger?: BuildLogger): Promise<BuildResult> {
    const log = logger ?? new BuildLogger();
    const startTime = Date.now();
    const abort = registerDockerBuild(config.sessionId);
    const cancelled = (): BuildResult => {
      log.step("build", "failed", "Image pull cancelled");
      return {
        sessionId: config.sessionId,
        status: "cancelled",
        durationMs: Date.now() - startTime,
        artifactOwned: false,
      };
    };

    try {
      if (abort.signal.aborted) return cancelled();

      const requestedRef = config.imageRef.trim();
      if (!requestedRef) throw new Error("Prebuilt image reference is required");

      log.step("build", "running", `Pulling prebuilt image ${requestedRef}`);
      try {
        await this.ensureDockerFeature(log);
      } catch (featureErr) {
        observeCaughtError(featureErr, "adapters/runtime/docker");
        throw new Error(this.formatDockerConnectivityError(featureErr));
      }
      const preparedImage = await this.prepareDeploymentImage(requestedRef, {
        force: config.forcePull,
        refreshMutableTag: config.refreshMutableTag,
        signal: abort.signal,
        logger: log,
      });

      // A pull cannot currently be interrupted through every Docker transport,
      // but cancellation must still prevent the acquired image from deploying.
      if (abort.signal.aborted) return cancelled();

      const deployRef = preparedImage.deploymentRef;
      log.log(
        deployRef === requestedRef
          ? `Image ${requestedRef} is ready.\n`
          : `Image ${requestedRef} is ready as ${deployRef}.\n`,
      );
      log.step("build", "completed", `Prebuilt image ${deployRef} is ready`);
      return {
        sessionId: config.sessionId,
        status: "deploying",
        imageRef: deployRef,
        durationMs: Date.now() - startTime,
        artifactOwned: false,
      };
    } catch (err) {
      observeCaughtError(err, "adapters/runtime/docker");
      if (abort.signal.aborted) return cancelled();
      const message = safeErrorMessage(err);
      log.step("build", "failed", `Image pull failed: ${message}`);
      return {
        sessionId: config.sessionId,
        status: "failed",
        durationMs: Date.now() - startTime,
        errorMessage: `Image pull failed: ${message}`,
        errorCause: err,
        artifactOwned: false,
      };
    } finally {
      log.flush();
      releaseDockerBuild(config.sessionId, abort);
    }
  }

  /**
   * Move an extract-only static build's files out of its builder image onto
   * `hostOutDir`, then delete the image.
   *
   * The ONE place this happens, shared by the single-app path
   * ({@link buildStaticToHost}) and the compose batch path ({@link buildImages}) —
   * they used to be destined to diverge, and the source path is subtle enough
   * (see `staticBuilderOutputPath`) that two copies would drift into extracting an
   * empty directory.
   */
  private async moveStaticBuildToHost(
    tag: string,
    config: BuildConfig,
    hostOutDir: string,
    log: BuildLogger,
  ): Promise<void> {
    // The builder's own output dir, resolved by the SAME helper the recipe used, so
    // the extractor can never read a different path than the build wrote.
    const docRoot = staticBuilderOutputPath(config);
    const sshExecutor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;
    // Name the path: when extraction fails, "which directory was it reading" is the
    // first question, and it's the one thing the old failure never said.
    log.log(`Moving built files out of the build container (${docRoot})...\n`);
    try {
      if (sshExecutor) {
        await this.extractDocRootOverSsh(sshExecutor, tag, docRoot, hostOutDir);
      } else {
        assertLocalHostExecutionAllowed();
        // A local daemon shares our disk, so let it copy in place. It reports back
        // false when it can't — VM-backed daemon, or a builder image with no shell —
        // and that's also the remote-daemon case, where the archive has to come over
        // the wire.
        const copiedInPlace =
          this.transport.kind === "socket" &&
          (await this.extractDocRootViaBindMount(tag, docRoot, hostOutDir));
        if (!copiedInPlace) {
          await this.extractDocRootViaDaemon(tag, docRoot, hostOutDir);
        }
      }
      await this.pruneBuildFilesFromDocRoot(config, hostOutDir, sshExecutor ?? null, log);
      log.log(`Static files ready at ${hostOutDir}\n`);
    } finally {
      // Files are on the host now; the builder image is dead weight. Best-effort —
      // a lingering image is harmless, a failed deploy over it is not.
      await this.removeImage(tag).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
    }
  }

  /**
   * Build a STATIC app in a Docker sandbox, then move the built files onto a host
   * directory the edge serves via nginx `root`. Reuses `build()` so Docker is
   * auto-ensured (ensureDockerFeature).
   *
   * NO RUNTIME IMAGE. `staticExtractOnly` stops the recipe at the builder stage and
   * the files are copied straight out of it. This used to build a full
   * `nginx:alpine` runtime stage — pulling that image, running six more steps, and
   * writing an nginx config nothing reads — only to `docker cp` the doc-root out
   * and delete the whole thing moments later. The edge already serves these files;
   * a second web server was never going to run.
   * Returns the host dir as `imageRef`, matching BareRuntime.build's host-dir
   * contract so the existing file-backed serve path (deployStatic /
   * resolveStaticRoot) consumes it unchanged. Never leaves a long-lived container:
   * the extraction container runs one `cp` (or isn't started at all, when the tar is
   * streamed instead) and is removed either way.
   */
  async buildStaticToHost(
    config: BuildConfig,
    hostOutDir: string,
    logger?: BuildLogger,
  ): Promise<BuildResult> {
    const log = logger ?? new BuildLogger();
    const buildResult = await this.build(
      { ...config, isStatic: true, staticExtractOnly: true },
      log,
    );
    // Failure / cancel bubbles up unchanged — the pipeline's existing status
    // checks handle it.
    if (buildResult.status !== "deploying" || !buildResult.imageRef) {
      return buildResult;
    }

    const tag = buildResult.imageRef;
    const extractStart = Date.now();
    // `build()` released its controller before returning, so nothing was watching
    // the extract — a `docker create` + `docker cp` of the whole output tree, long
    // enough to cancel through. Re-register to stay cancellable across it;
    // registerDockerBuild pre-aborts from the pending map, so a cancel that landed
    // inside that gap is not lost.
    const abort = registerDockerBuild(config.sessionId);
    // The caller sees ONE build, so the reported duration covers image + extract.
    const elapsed = () => (buildResult.durationMs ?? 0) + (Date.now() - extractStart);
    const cancelled = (): BuildResult => {
      log.step("build", "failed", "Static extract cancelled");
      return { sessionId: config.sessionId, status: "cancelled", durationMs: elapsed() };
    };
    try {
      await this.moveStaticBuildToHost(tag, config, hostOutDir, log);
      if (abort.signal.aborted) return cancelled();
      return {
        sessionId: config.sessionId,
        status: "deploying",
        imageRef: hostOutDir,
        managedCacheTargets: buildResult.managedCacheTargets,
        ...(buildResult.baseImages && { baseImages: buildResult.baseImages }),
        durationMs: elapsed(),
      };
    } catch (err) {
      observeCaughtError(new Error(log.errorMessage(err)), "adapters/runtime/docker");
      // cancelBuild force-removes containers carrying this build's label, which is
      // how the extract container dies mid-`cp`. That throw is the cancel, not a
      // static-build failure.
      if (abort.signal.aborted || err instanceof BuildCancelledError) return cancelled();
      const msg = log.errorMessage(err);
      log.step("build", "failed", `Static extract failed: ${msg}`);
      return {
        sessionId: config.sessionId,
        status: "failed",
        durationMs: elapsed(),
        errorMessage: `Static extract failed: ${msg}`,
        errorCause: err,
      };
    } finally {
      log.flush();
      releaseDockerBuild(config.sessionId, abort);
    }
  }

  /**
   * THE CONTRACT all three extractors satisfy: once one returns, `hostOutDir` holds
   * the doc-root's CONTENTS directly — `index.html` at the top, no wrapping
   * directory. OpenResty's `root` points straight at it, so one stray level is a
   * silent 404 for the whole site.
   *
   * They reach that shape differently, which is why the rule is stated here once
   * instead of in each branch:
   *   - `docker cp <cid>:<root>/.` and `cp -a <root>/. <out>/` — the trailing `/.`
   *     means "contents of", so there is nothing to strip.
   *   - `getArchive({path: <root>})` — the tar is rooted at the doc-root's own
   *     basename (`dist/`, `build/`, …), so exactly one leading component is
   *     stripped.
   *
   * The other half of the contract is that hostOutDir is non-EMPTY, which is what
   * this enforces. It has to be checked per-path (three different filesystems) but
   * the rule and its wording live here, because the failure it prevents is the
   * expensive one: every extractor can succeed having copied nothing, which deploys
   * green and then 404s the entire site.
   */
  /**
   * Names that must never end up in a public doc-root, matched at its TOP LEVEL
   * only.
   *
   * `.git` is the repository — serving it publishes full source history. The
   * Dockerfiles and `.dockerignore` are OUR build inputs, and one of them is
   * literally written into the tree by `resolveServiceDockerfile`.
   */
  private static readonly DOC_ROOT_EXCLUDED = [
    ".dockerignore",
    ".git",
    "Dockerfile",
    "Dockerfile.*",
  ];

  /**
   * Remove build inputs from an extracted static doc-root, then re-assert the
   * contract that it still holds something servable.
   *
   * Only runs when the doc-root IS the build context — `outputDirectory` empty or
   * "." — which is the zero-build "just files, index.html at the root" project. A
   * real output directory (`dist`, `build`) is written by the build and contains
   * none of this, so the prune is a no-op there.
   *
   * Two distinct problems, one fix. The build context is pruned by `.dockerignore`
   * and THEN the generated recipe is written into it, so for these projects the
   * published site contained `.dockerignore` + `Dockerfile.openship…` — and any
   * tracked `.git` — at their own public URLs. Worse, those files count as
   * content: a repo with an allowlist `.dockerignore` (`*` + `!src`) extracted to
   * a tree holding ONLY the two build files, which passed the non-empty check and
   * deployed green as a site that 404s every request. Pruning first and
   * re-checking after is what makes that check mean "there is something to serve".
   */
  private async pruneBuildFilesFromDocRoot(
    config: BuildConfig,
    hostOutDir: string,
    sshExecutor: CommandExecutor | null,
    log: BuildLogger,
  ): Promise<void> {
    if (staticBuilderOutputPath(config) !== builderContextRoot(config)) return;

    if (sshExecutor) {
      const globs = DockerRuntime.DOC_ROOT_EXCLUDED.map((name) => `${sq(hostOutDir)}/${name}`).join(
        " ",
      );
      // Unquoted globs on purpose (the DIRECTORY is quoted): `Dockerfile.*` has to
      // expand on the remote shell. A glob that matches nothing expands to itself,
      // which `rm -rf` treats as an absent path — exit 0, nothing removed.
      await sshExecutor.exec(`rm -rf ${globs}`).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
      log.log(`Excluded build files from the published output (${hostOutDir}).\n`);
      const listing = (
        await sshExecutor.exec(`ls -A ${sq(hostOutDir)} | head -1`).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return "x"; })
      ).trim();
      this.assertDocRootServable(!listing, hostOutDir);
      return;
    }

    const { readdir, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const entries = await readdir(hostOutDir).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return null; });
    // Unreadable is INCONCLUSIVE, never "empty" — a probe that cannot look must not
    // fail a deploy (same rule as isEmptyDir).
    if (entries === null) return;
    const doomed = entries.filter((name) => isExcludedDocRootEntry(name));
    for (const name of doomed) {
      await rm(join(hostOutDir, name), { recursive: true, force: true }).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      });
    }
    if (doomed.length > 0) {
      log.log(`Excluded build files from the published output: ${doomed.join(", ")}\n`);
    }
    this.assertDocRootServable(entries.length === doomed.length, hostOutDir);
  }

  /** Post-prune half of the doc-root contract: build inputs are not content. */
  private assertDocRootServable(isEmpty: boolean, hostOutDir: string): void {
    if (!isEmpty) return;
    throw new Error(
      `the static output at ${hostOutDir} contains only build files (Dockerfile / ` +
        `.dockerignore) and nothing to serve — check the project's output directory ` +
        `setting and its .dockerignore.`,
    );
  }

  private assertDocRootFilled(isEmpty: boolean, docRoot: string): void {
    if (!isEmpty) return;
    throw new Error(
      `static extract produced no files from ${docRoot} in the build container — ` +
        `check the project's output directory setting.`,
    );
  }

  /** Remote host: disk-to-disk via the host's own docker CLI — never stream a
   *  large tar over the SSH dockerode bridge (same rationale as saveImage/pullImage). */
  private async extractDocRootOverSsh(
    sshExecutor: CommandExecutor,
    tag: string,
    docRoot: string,
    hostOutDir: string,
  ): Promise<void> {
    const cid = (await sshExecutor.exec(`docker create ${sq(tag)}`)).trim();
    try {
      // The PARENT, not `hostOutDir` itself: promote renames this dir into
      // releases/, and rename(2) needs write permission on the source's parent.
      // Ensuring `.builds` covers the dir it will create here too, so the leaf
      // comes out user-owned from a plain mkdir.
      await ensureOwnedDir(sshExecutor, dirOf(hostOutDir));
      await sshExecutor.exec(`mkdir -p ${sq(hostOutDir)}`);
      // `/.` → contents, so no strip step (see the contract above).
      await sshExecutor.exec(`docker cp ${sq(`${cid}:${docRoot}/.`)} ${sq(hostOutDir)}`);
      // `docker cp` of an empty dir exits 0, so the contract is checked here.
      const listing = (
        await sshExecutor.exec(`ls -A ${sq(hostOutDir)} | head -1`).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return ""; })
      ).trim();
      this.assertDocRootFilled(!listing, docRoot);
    } finally {
      await sshExecutor.exec(`docker rm ${sq(cid)}`).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
    }
  }

  /**
   * LOCAL DAEMON: let the daemon do the copy on its own disk. The builder image is
   * run once with `hostOutDir` bind-mounted, and it `cp -a`s the doc-root across.
   * No archive crosses this process at all.
   *
   * This exists because streaming the doc-root out via `getArchive` is undebuggable
   * when it goes wrong. Once the daemon has sent 200 + headers for an archive it has
   * NO way to report a mid-archive failure — an unreadable file, a socket/fifo, a
   * path it can't stat — so it just closes the connection. The client sees a
   * truncated body and the only symptom anywhere is `tar: Unexpected EOF in
   * archive`, with the actual cause visible solely in the daemon's own log. That is
   * the failure this method removes: `cp` runs in the container, so a real error
   * arrives as real stderr and a real exit code.
   *
   * Requires that the daemon's filesystem IS this process's filesystem, which is
   * true for DooD (`/opt/openship/static` is a host bind mount at the same path
   * inside and out — see docker/docker-compose.yml) and false for a VM-backed
   * daemon (Docker Desktop, Colima), where `hostOutDir` resolves inside the VM and
   * the copy would land somewhere this process can't see.
   *
   * So it PROVES the assumption instead of trusting the transport: a sentinel file
   * is written here and the container refuses to copy unless it can see it. A
   * daemon that can't reach our disk exits 97 and the caller streams instead. That
   * check is folded into the same container run — no extra round trip — because
   * getting it wrong means an empty doc-root, i.e. a site that deploys green and
   * serves 404s.
   *
   * Returns false when the bind isn't shared; throws on a real copy failure.
   */
  private async extractDocRootViaBindMount(
    tag: string,
    docRoot: string,
    hostOutDir: string,
  ): Promise<boolean> {
    const { mkdir, readdir, writeFile, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { randomBytes } = await import("node:crypto");
    await mkdir(hostOutDir, { recursive: true });
    const OUT = "/__openship_out";
    const probe = `.openship-extract-probe-${randomBytes(6).toString("hex")}`;
    await writeFile(join(hostOutDir, probe), "probe");
    const container = await this.docker.createContainer({
      Image: tag,
      // Override the ENTRYPOINT: builder base images (node, bun) ship a
      // docker-entrypoint.sh that would swallow this Cmd.
      Entrypoint: ["/bin/sh", "-c"],
      Cmd: [
        `set -e; test -f ${sq(`${OUT}/${probe}`)} || exit 97; ` +
          `cp -a ${sq(docRoot)}/. ${OUT}/; rm -f ${sq(`${OUT}/${probe}`)}`,
      ],
      // Root, explicitly. A builder image that sets `USER node`/`USER bun` would
      // otherwise run this copy unprivileged and fail writing into a root-owned
      // output dir — the two paths this replaces both run with daemon privileges,
      // so anything less would be a NEW failure this change introduced.
      User: "0:0",
      HostConfig: {
        // `:z` matches how compose mounts this dir — required on SELinux hosts for
        // the container to write, and ignored where SELinux is off.
        Binds: [`${hostOutDir}:${OUT}:z`],
      },
    });
    try {
      // A builder image with no shell (distroless/scratch) can't run this at all.
      // That's not a reason to fail the deploy — fall back to streaming, same as an
      // unshared filesystem.
      try {
        await container.start();
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        return false;
      }
      const status = await container.wait();
      // The daemon mounted a different filesystem than ours — not an error, just
      // not a shortcut we can take here.
      if (status.StatusCode === 97) return false;
      if (status.StatusCode !== 0) {
        const logs = await container
          .logs({ stdout: true, stderr: true, tail: 40 })
          .then((b) => Buffer.from(b as unknown as Buffer).toString("utf8"))
          // Strip the 8-byte stream framing so the operator reads text, not control
          // bytes (these logs are multiplexed — Tty is false).
          .then((s) => s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").trim())
          .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return ""; });
        throw new Error(
          `static extract failed copying ${docRoot} out of the build container ` +
            `(exit ${status.StatusCode})${logs ? `: ${logs.slice(-500)}` : ""}`,
        );
      }
      const entries = (await readdir(hostOutDir).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return [] as string[]; })).filter(
        (e) => e !== probe,
      );
      this.assertDocRootFilled(entries.length === 0, docRoot);
      return true;
    } finally {
      await container.remove({ force: true }).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
      // The container removes the sentinel on success; clear it on every other path
      // so it can't end up served as part of the site.
      await rm(join(hostOutDir, probe), { force: true }).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
    }
  }

  /** Remote TCP daemon: no shared filesystem and no local `docker` CLI, so the tar
   *  has to come through dockerode and be extracted onto THIS process's disk. */
  private async extractDocRootViaDaemon(
    tag: string,
    docRoot: string,
    hostOutDir: string,
  ): Promise<void> {
    const { mkdir, readdir } = await import("node:fs/promises");
    const { spawn } = await import("node:child_process");
    const { pipeline } = await import("node:stream/promises");
    await mkdir(hostOutDir, { recursive: true });
    const container = await this.docker.createContainer({ Image: tag });
    try {
      const tarStream = (await container.getArchive({ path: docRoot })) as unknown as Readable;
      // The archive is rooted at the doc-root's own basename → strip that ONE
      // component (contract above).
      const extract = spawn("tar", ["-x", "--strip-components=1", "-C", hostOutDir]);
      let errBuf = "";
      extract.stderr.on("data", (d) => (errBuf += d.toString()));
      const exited = new Promise<number>((resolve) => {
        extract.on("close", (code) => resolve(code ?? 0));
        extract.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/runtime/docker"); return resolve(-1); });
      });

      // `pipeline`, NOT `.pipe()`. pipe propagates neither a mid-transfer source
      // error nor the child's stdin flush, so a truncated archive surfaced only as
      // tar's own "Unexpected EOF in archive" — the actual cause discarded, and the
      // write side possibly still in flight when we resolved. pipeline awaits the
      // flush, destroys both ends on failure, and rethrows the SOURCE error.
      let streamError: unknown;
      await pipeline(tarStream, extract.stdin).catch((err) => {
        observeCaughtError(err, "adapters/runtime/docker");
        streamError = err;
      });
      const code = await exited;

      const tarErr = errBuf.trim();
      // Which half of the pipe to blame. tar's own stderr wins when it has something
      // concrete to say (a bad option, a full disk). Otherwise a transport failure is
      // the real story — reporting tar's EOF there points at the wrong half, which is
      // exactly how this failure mode stayed undiagnosable.
      if (streamError && !(code !== 0 && tarErr)) {
        throw new Error(
          `static extract failed reading ${docRoot} from the build container: ` +
            `${safeErrorMessage(streamError)}${tarErr ? ` (tar: ${tarErr.slice(-200)})` : ""}`,
        );
      }
      if (code !== 0) {
        throw new Error(`static extract failed (tar ${code}): ${tarErr.slice(-500)}`);
      }

      // An archive truncated on a block boundary makes tar exit 0 having written
      // NOTHING (contract above).
      const entries = await readdir(hostOutDir).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return [] as string[]; });
      this.assertDocRootFilled(entries.length === 0, docRoot);
    } finally {
      await container.remove({ force: true }).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      });
    }
  }

  /**
   * Batch build: clone + prune the shared source ONCE, then build every image
   * from that single tree. For SSH the context is transferred ONCE and each
   * image builds on the remote against it. Eliminates the per-service re-clone
   * / re-transfer that N separate build() calls incur — every service builds on
   * the SAME daemon, so the source only needs to arrive once.
   *
   * Prepare-phase logs (clone/transfer) go to `prepareLogger`; each image's
   * build output goes to its own `spec.logger`.
   */
  async buildImages(
    specs: Array<{
      config: BuildConfig;
      serviceName: string;
      logger: BuildLogger;
      requireRepositoryDockerfile?: boolean;
      onStart?: () => void;
      onResult?: (result: BuildResult) => void;
    }>,
    prepareLogger: BuildLogger,
    options?: Parameters<NonNullable<MultiServiceRuntimeAdapter["buildImages"]>>[2],
  ): Promise<Array<{ serviceName: string; result: BuildResult }>> {
    if (specs.length === 0) return [];
    for (const spec of specs) spec.logger.protectBuild(spec.config);
    prepareLogger.protectSecrets(specs.flatMap(spec => buildSecretValues(spec.config)));

    try {
      await this.ensureDockerFeature(prepareLogger);
    } catch (featureErr) {
      observeCaughtError(featureErr, "adapters/runtime/docker");
      throw new Error(this.formatDockerConnectivityError(featureErr));
    }

    specs = await Promise.all(specs.map(async spec => ({ ...spec, config: await this.cachedBuildConfig(spec.config) })));

    // Every service in a compose/monorepo build shares ONE repo+branch+commit,
    // so the first spec's source config drives the single clone.
    const source = specs[0]!.config;
    const isSsh = (this.transport.kind === "ssh" || this.transport.kind === "cloud") && !!this.connectionOptions?.executor;
    const cloneOnServer = isSsh && !!source.cloneOnServer;
    const remoteContextDir = `/tmp/openship-build-${source.sessionId}`;

    // Register EVERY service's build up front, before the shared clone/transfer:
    // a cancel that lands during that shared phase must be seen by all of them,
    // and cancelBuild() only reaches builds that are already registered.
    const abortControllers = new Map(
      specs.map((spec) => [spec.config.sessionId, registerDockerBuild(spec.config.sessionId)]),
    );
    const isCancelled = (sessionId: string): boolean =>
      abortControllers.get(sessionId)?.signal.aborted === true;
    // `every`, not `some`: the shared phases below are shared, so they may only be
    // skipped when there is no surviving service left to need them. Today a cancel
    // covers a whole compose deploy at once (cancelCovers matches every
    // `<parent>-<serviceId>`), but `some` would silently starve the survivors of
    // their context the day per-service cancellation exists.
    const allCancelled = (): boolean =>
      [...abortControllers.values()].every((c) => c.signal.aborted);
    // Source preparation belongs to all services. Abort it only when the last
    // consumer cancels, so cancelling one service cannot starve its siblings.
    const sourceAbort = new AbortController();
    const cancelSource = () => {
      if (allCancelled()) sourceAbort.abort();
    };
    for (const controller of abortControllers.values()) {
      controller.signal.addEventListener("abort", cancelSource, { once: true });
    }
    cancelSource();
    const cancelledResult = (sessionId: string, startedAt: number): BuildResult => ({
      sessionId,
      status: "cancelled",
      durationMs: Date.now() - startedAt,
    });
    const cancelledBatch = () => {
      const startedAt = Date.now();
      return specs.map(spec => {
        const result = cancelledResult(spec.config.sessionId, startedAt);
        spec.onResult?.(result);
        return { serviceName: spec.serviceName, result };
      });
    };

    let tree: Awaited<ReturnType<typeof prepareSourceTree>> | null = null;
    let sharedWorker = false;
    let protectedBatch = false;
    let imagePreparation: Promise<PromiseSettledResult<void>[]> | undefined;
    const prepareImages = () => {
      if (options?.prepareImages && !imagePreparation && !allCancelled()) {
        imagePreparation = Promise.allSettled([
          Promise.resolve().then(() => options.prepareImages!(sourceAbort.signal)),
        ]);
      }
    };
    try {
      // Cancelled while these controllers were being registered. Bail BEFORE the
      // clone: it is the most expensive thing this method does on the host, and a
      // build nobody is waiting for should not pay for a full `git clone`.
      if (allCancelled()) {
        return cancelledBatch();
      }

      // Acquire the shared source ONCE: clone-on-server clones directly on the
      // remote host (no transfer); otherwise clone on the orchestrator (and
      // transfer the tree below).
      if (cloneOnServer) {
        prepareLogger.step("clone", "running", "Cloning source on the server...");
        await this.cloneSourceOnRemote(source, remoteContextDir, prepareLogger, sourceAbort.signal);
        prepareLogger.step("clone", "completed", "Source cloned on the server");
      } else {
        prepareLogger.step("clone", "running", "Preparing shared build context...");
        tree = await prepareSourceTree(source, {
          onLog: prepareLogger.callback,
          // Any service building from its OWN `build:` directory makes the source
          // root's `.dockerignore` the wrong file to prune this SHARED tree with —
          // it would delete files the other contexts need. Those builds filter their
          // own context instead; see SourceTree.dockerignorePruned.
          //
          // A malformed value throws here; `true` is the safe answer for it, because
          // it only skips a destructive prune. Letting the throw out would fail the
          // WHOLE batch, while per-spec resolution below reports it against the one
          // service that owns it.
          perServiceBuildContexts: specs.some((spec) => {
            try {
              return Boolean(dockerBuildContextDirectory(spec.config));
            } catch (diagnosticFailure) {
              observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
              return true;
            }
          }),
        });
      }

      // Resolve/generate each service's Dockerfile INTO the shared tree, with a
      // per-service generated name so concurrent builds never clobber each other.
      const resolvedList = await Promise.all(
        specs.map(async (spec) => {
          const generatedName = `Dockerfile.openship.${spec.config.sessionId}`;
          const requireRepo = spec.requireRepositoryDockerfile ?? spec.config.stack === "docker";
          try {
            if (cloneOnServer) {
              const { remoteBuildDir, dockerfileName, usesRepositoryDockerfile } = await this.resolveRemoteDockerfile(
                spec.config,
                remoteContextDir,
                generatedName,
                requireRepo,
                spec.logger,
              );
              return {
                spec,
                dockerfileName,
                remoteBuildSubdir: dockerBuildContextDirectory(spec.config),
                remoteBuildDir,
                buildContextDir: null as string | null,
                contextEntries: null as string[] | null,
                ignoreContextPath: undefined as ((path: string) => boolean) | undefined,
                // Only the dockerode branch consults it, and clone-on-server never
                // reaches that branch (it is SSH by construction).
                requiresBuildKit: false,
                usesRepositoryDockerfile,
                error: null as string | null,
              };
            }
            const resolved = await resolveServiceDockerfile(tree!.contextDir, spec.config, {
              requireRepositoryDockerfile: requireRepo,
              generatedName,
              dockerignorePruned: tree!.dockerignorePruned,
              onLog: spec.logger.callback,
            });
            return {
              spec,
              dockerfileName: resolved.dockerfileName,
              remoteBuildSubdir: resolved.contextSubdir,
              remoteBuildDir: resolved.contextSubdir
                ? `${remoteContextDir}/${resolved.contextSubdir}`
                : remoteContextDir,
              buildContextDir: resolved.buildContextDir as string | null,
              contextEntries: resolved.contextEntries,
              ignoreContextPath: resolved.ignoreContextPath,
              requiresBuildKit: resolved.requiresBuildKit,
              usesRepositoryDockerfile: resolved.usesRepositoryDockerfile,
              error: null as string | null,
            };
          } catch (err) {
            observeCaughtError(new Error(spec.logger.errorMessage(err)), "adapters/runtime/docker");
            return {
              spec,
              dockerfileName: null as string | null,
              remoteBuildSubdir: "",
              remoteBuildDir: remoteContextDir,
              buildContextDir: null as string | null,
              contextEntries: null as string[] | null,
              ignoreContextPath: undefined as ((path: string) => boolean) | undefined,
              requiresBuildKit: false,
              usesRepositoryDockerfile: true,
              error: spec.logger.errorMessage(err),
            };
          }
        }),
      );

      // Local-clone path: report context size + transfer the shared tree ONCE.
      // (clone-on-server already put the tree on the remote — nothing to transfer.)
      if (!cloneOnServer && tree) {
        try {
          const sizeBytes = await this.estimateContextSize(tree.contextDir);
          prepareLogger.step(
            "clone",
            "completed",
            `Shared build context ready (${(sizeBytes / 1024 / 1024).toFixed(1)} MB)`,
          );
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          prepareLogger.step("clone", "completed", "Shared build context ready");
        }
        // Don't push megabytes at a host whose build the user already cancelled.
        if (isSsh && !allCancelled()) {
          await this.transferBuildContext(tree.contextDir, remoteContextDir, prepareLogger);
        }
      }

      // One project owns one worker and aggregate resource budget for the whole
      // batch. Individual commands must never remove a sibling's active worker.
      const sameBudget = specs.every(spec => spec.config.projectId === source.projectId &&
        JSON.stringify(dockerBuildResourceLimits(spec.config.resources)) ===
          JSON.stringify(dockerBuildResourceLimits(source.resources)));
      const concurrency = isSsh && sameBudget ? await this.batchBuildConcurrency(source, specs.length) : 1;
      const refreshedDockerfiles = new Set(resolvedList.filter(item => shouldPinDockerfileBaseImages(item.spec.config))
        .map(item => `${item.remoteBuildDir}/${item.dockerfileName}`));
      if (isSsh && sameBudget && !allCancelled() && resolvedList.some(item => !item.error && item.dockerfileName)) {
        sharedWorker = true;
        protectedBatch = !this.usesNativeBuild(source);
        if (protectedBatch) await this.startProtectedBuildWorker(source, prepareLogger, sourceAbort.signal);
      }
      prepareLogger.log(`Building ${specs.length} images with up to ${concurrency} concurrent builds; startup dependencies apply after images are ready.\n`);
      // Cloud worker setup checks for unsettled host commands. Start pulls only
      // after setup, and drain them before cleanup makes the same safety check.
      // Separate per-service workers (different budgets) keep their serial setup.
      if (sharedWorker || !isSsh) prepareImages();
      const results = await mapConcurrent(resolvedList, concurrency, async ({

        spec,
        dockerfileName,
        remoteBuildDir,
        remoteBuildSubdir,
        buildContextDir,
        contextEntries,
        ignoreContextPath,
        requiresBuildKit,
        usesRepositoryDockerfile,
        error,
      }) => {
        const startedAt = Date.now();
        const tag = this.imageTag(spec.config.slug, spec.config.sessionId);
        const signal = abortControllers.get(spec.config.sessionId)?.signal;

        // Cancelled before this service's turn came up (builds are sequential, so
        // most services of a cancelled compose deploy land here). Reported as
        // "cancelled", never "failed" — the pipeline branches on it.
        if (isCancelled(spec.config.sessionId)) {
          const result = cancelledResult(spec.config.sessionId, startedAt);
          spec.onResult?.(result);
          return { serviceName: spec.serviceName, result };
        }

        if (error || !dockerfileName) {
          const result: BuildResult = {
            sessionId: spec.config.sessionId,
            status: "failed",
            durationMs: Date.now() - startedAt,
            errorMessage: error ?? "Failed to resolve Dockerfile",
          };
          spec.onResult?.(result);
          return { serviceName: spec.serviceName, result };
        }

        // This image's build starts now — flip its status so the UI follows it.
        spec.onStart?.();

        try {
          if (remoteBuildSubdir) {
            spec.logger.log(`Using Docker build context: ${remoteBuildSubdir}\n`);
          }

          let baseImages: BaseImageReceipt[] | undefined;
          if (isSsh) {
            const build = () => this.buildImageOnRemote(
              spec.config, remoteBuildDir, dockerfileName, tag, spec.logger,
              { signal, requiresBuildKit, usesRepositoryDockerfile, sharedWorker },
            );
            const dockerfile = `${remoteBuildDir}/${dockerfileName}`;
            // Security refresh temporarily pins FROM lines. Include ordinary
            // readers of that same Dockerfile in the lock, not only the writer.
            baseImages = refreshedDockerfiles.has(dockerfile)
              ? await withKeyedMutex(`dockerfile-refresh:${this.transport.description}:${dockerfile}`, build)
              : await build();
          } else {
            // The shared tree belongs to the batch, so only restore this
            // Dockerfile here; outer cleanup runs after every service finishes.
            baseImages = await this.buildViaDockerode(spec.config, {
              buildContextDir: buildContextDir ?? tree!.contextDir,
              contextEntries: contextEntries ?? [],
              dockerfileName,
              requiresBuildKit,
              usesRepositoryDockerfile,
              ignoreContextPath,
              cleanup: async () => {},
            }, tag, spec.logger, signal);
          }

          // Same last gate as build(): an image that finished under a cancel must
          // not come back "deploying", or the compose pipeline deploys it anyway.
          if (isCancelled(spec.config.sessionId)) {
            const result = cancelledResult(spec.config.sessionId, startedAt);
            spec.onResult?.(result);
            return { serviceName: spec.serviceName, result };
          }

          await this.verifyImageBuilt(tag);

          // Extract-only static service: the edge serves these files from the host,
          // so lift them out of the builder and hand back the DIRECTORY as imageRef.
          // Done inside the batch so the shared clone/transfer is still paid once —
          // routing it through buildStaticToHost would re-clone per service.
          if (spec.config.staticExtractOnly && spec.config.staticOutDir) {
            await this.moveStaticBuildToHost(
              tag,
              spec.config,
              spec.config.staticOutDir,
              spec.logger,
            );
            // The extract is a `docker create` + `docker cp` of the whole output
            // tree over SSH — long enough to cancel through. Re-gate: the check
            // above ran before it, and a "deploying" here deploys the deployment
            // the user cancelled. The half-copied dir is per-build and unreferenced.
            const result = isCancelled(spec.config.sessionId)
              ? cancelledResult(spec.config.sessionId, startedAt)
              : {
                  sessionId: spec.config.sessionId,
                  status: "deploying" as const,
                  imageRef: spec.config.staticOutDir,
                  managedCacheTargets: await this.managedCacheReceipt(tag, spec.logger),
                  ...(baseImages && { baseImages }),
                  durationMs: Date.now() - startedAt,
                };
            spec.onResult?.(result);
            return { serviceName: spec.serviceName, result };
          }

          spec.logger.log(`Image ${tag} is ready.\n`);
          const result: BuildResult = {
            sessionId: spec.config.sessionId,
            status: "deploying",
            imageRef: tag,
            durationMs: Date.now() - startedAt,
            managedCacheTargets: await this.managedCacheReceipt(tag, spec.logger),
            ...(baseImages && { baseImages }),
          };
          spec.onResult?.(result);
          return { serviceName: spec.serviceName, result };
        } catch (err) {
          observeCaughtError(new Error(spec.logger.errorMessage(err)), "adapters/runtime/docker");
          // A cancelled build surfaces as an aborted stream or BuildCancelledError;
          // either way it is not a build failure.
          if (isCancelled(spec.config.sessionId) || err instanceof BuildCancelledError) {
            spec.logger.log("Docker build cancelled\n", "error");
            const result = cancelledResult(spec.config.sessionId, startedAt);
            spec.onResult?.(result);
            return { serviceName: spec.serviceName, result };
          }
          const msg = spec.logger.errorMessage(err);
          spec.logger.log(`Docker build failed: ${msg}\n`, "error");
          const result: BuildResult = {
            sessionId: spec.config.sessionId,
            status: "failed",
            durationMs: Date.now() - startedAt,
            errorMessage: `Docker build failed: ${msg}`,
            errorCause: err,
          };
          spec.onResult?.(result);
          return { serviceName: spec.serviceName, result };
        }
      });
      prepareImages();
      const preparation = (await imagePreparation)?.[0];
      if (preparation?.status === "rejected") throw preparation.reason;
      return results;
    } catch (error) {
      sourceAbort.abort();
      if (allCancelled()) return cancelledBatch();
      throw error;
    } finally {
      await imagePreparation;
      try {
        if (sharedWorker) {
          if (protectedBatch) await this.cleanupProtectedBuildWorker(source.projectId);
          else await this.retainNativeBuildCache(prepareLogger);
        }
      } finally {
        for (const [sessionId, abort] of abortControllers) {
          abort.signal.removeEventListener("abort", cancelSource);
          releaseDockerBuild(sessionId, abort);
        }
        for (const spec of specs) spec.logger.flush();
        prepareLogger.flush();
      }
      if (isSsh) {
        await this.connectionOptions?.executor?.exec(`rm -rf ${sq(remoteContextDir)}`, { timeout: 10_000 }).catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          /* best effort */
        });
      }
      if (tree) await tree.cleanup();
    }
  }

  async cancelBuild(sessionId: string): Promise<void> {
    // A compose deploy registers one build per service under `<sessionId>-<serviceId>`,
    // so abort every active build this id covers, not just an exact match.
    for (const [activeId, abort] of activeDockerBuilds) {
      if (cancelCovers(sessionId, activeId)) abort.abort();
    }
    // Recorded unconditionally: "something was active" does NOT mean every build
    // this cancel covers has registered — the later services of a compose deploy
    // may still be queued behind the one that's running.
    recordPendingCancellation(sessionId);

    // Closing an SSH channel normally sends SIGHUP to its remote shell, but a
    // host-side `docker build` may outlive that channel while the daemon keeps
    // working. Kill whatever is running in this session's private context dirs,
    // sharing BareRuntime's sweep. A no-op for local/TCP runtimes and when the
    // command has already exited.
    const executor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : undefined;
    if (executor) {
      await killProcessesUnderDir(executor, `/tmp/openship-build-${sessionId}`, {
        includeSuffixed: true,
      });
    }

    // Attempt to find and kill the build container by label. Filtered on the label
    // KEY, not `key=value`: a compose service's container carries the derived
    // `<sessionId>-<serviceId>`, which an exact-value filter would never match.
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: [OPENSHIP_LABEL.build] },
    });
    for (const c of containers) {
      const buildId = c.Labels?.[OPENSHIP_LABEL.build];
      if (!buildId || !cancelCovers(sessionId, buildId)) continue;
      // Runtime containers inherit the image's build label. The deployment
      // worker owns their teardown (and may be preserving them for a record-only
      // delete), so interrupting a build must never remove a deployed workload.
      if (c.Labels?.[OPENSHIP_LABEL.deployment]) continue;
      try {
        await this.docker.getContainer(c.Id).remove({ force: true });
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* already removed */
      }
    }
  }

  async getBuildLogs(sessionId: string): Promise<LogEntry[]> {
    void sessionId;
    return [];
  }

  // ── Deploy lifecycle ───────────────────────────────────────────────────

  /** Transport policy, never a caller-controlled bind address. Cloud's managed
   * ingress reaches workspace ports; self-hosted edge reaches loopback only. */
  protected async deploymentPorts(config: DeployConfig) {
    return config.portless
      ? []
      : [{ port: config.port, hostIp: "127.0.0.1", hostPort: config.hostPort }];
  }

  // Per-operation preparation, not a host inventory cache. The pipeline can
  // remove the outgoing service before activation, so keep its verified binds
  // on this exact configuration object until the handover completes.
  private readonly preparedVolumes = new WeakMap<DeployConfig | MultiServiceDeployConfig, string[]>();
  /** Only server-created, validated plans may bypass the ordinary replacement. */
  private readonly stagedServices = new WeakSet<MultiServiceDeployConfig>();

  /** Plan optional overlap without changing the incumbent or imposing new caps. */
  async prepareServiceCutover(
    group: MultiServiceGroupHandle,
    config: MultiServiceDeployConfig,
    options: { executor?: CommandExecutor | null; onLog?: LogCallback } = {},
  ): Promise<DockerServiceCutover | null> {
    const fallback = (reason: string) => {
      options.onLog?.({
        timestamp: new Date().toISOString(),
        level: "info",
        message: `Keeping normal service replacement: ${reason}.\n`,
      });
      return null;
    };
    // Managed ingress publishes fixed workspace ports inside its provisioning
    // lock. It keeps that existing replacement path; never nest that lock here.
    if ((config.replicas ?? 1) > 1 || (config.previousContainerId && isDockerReplicaRef(config.previousContainerId))) return null;
    if (this.transport.kind === "cloud") return fallback("managed ingress uses fixed host ports");
    const previousContainerId = config.previousContainerId;
    if (!previousContainerId) return null;
    const executor = options.executor ?? this.connectionOptions?.executor;
    if (!executor) return fallback("deployment-host headroom cannot be verified");
    if (!config.resources?.cpuCores || !config.resources?.memoryMb)
      return fallback("overlap demand is unknown without saved CPU and memory limits");
    if (!config.publicPort) return fallback("this service has no readiness probe port");
    try {
      return await withTimeout(
        (async () => {
          await this.assertContainerAccess(previousContainerId);
          const previous = await this.docker.getContainer(previousContainerId).inspect();
          const labels = previous.Config?.Labels ?? {};
          if (
            labels[OPENSHIP_LABEL.project] !== config.projectId ||
            labels[OPENSHIP_LABEL.service] !== config.serviceName
          )
            return fallback("the outgoing service ownership is unverified");
          const networks = Object.entries(previous.NetworkSettings?.Networks ?? {});
          if (
            networks.length !== 1 ||
            !networks.some(
              ([name, endpoint]) => name === group.id || endpoint.NetworkID === group.id,
            )
          )
            return fallback("the outgoing service has additional or shared networks");
          if (
            networks.some(
              ([, endpoint]) =>
                endpoint.IPAMConfig?.IPv4Address || endpoint.IPAMConfig?.IPv6Address,
            )
          )
            return fallback("the service has a fixed network address");
          const image = await this.inspectDeploymentImage(config.image);
          const health =
            toDockerHealthcheck(config.advanced?.healthcheck) ?? image.Config?.Healthcheck;
          if (health?.Test?.[0] && health.Test[0] !== "NONE")
            return fallback("the service uses its own Docker health-check lifecycle");
          const resolved =
            this.preparedVolumes.get(config) ?? (await this.serviceVolumeBinds(config));
          // Compare canonical host paths. A symlink to the same data must not bypass
          // the shared-writer guard just because its spelling differs.
          const canonical = async (source: string) => {
            if (!source.startsWith("/")) return source;
            const path = (
              await executor.exec(`readlink -f -- ${sq(source)}`, { timeout: 5_000 })
            ).trim();
            if (!path.startsWith("/") || path.includes("\n"))
              throw new Error("Cannot verify the shared storage path");
            return path;
          };
          const volumes = await Promise.all(
            resolved.map(async (bind) => {
              const mount = parseVolumeMount(bind);
              return formatVolumeMount({ ...mount, source: await canonical(mount.source) });
            }),
          );
          const incumbentMounts = await Promise.all(
            (previous.Mounts ?? []).map(async (mount) => ({
              ...mount,
              Source: mount.Source ? await canonical(mount.Source) : mount.Source,
            })),
          );
          const [host, daemon] = await withTimeout(
            Promise.all([readServerStats(executor), this.docker.info()]),
            15_000,
            "Deployment-host headroom measurement timed out",
          );
          // A Desktop VM's daemon is not the API machine. Never spend the API host's
          // free RAM/CPU as if it belonged to that daemon.
          if (
            daemon.OSType !== "linux" ||
            !daemon.NCPU ||
            !daemon.MemTotal ||
            /docker desktop|colima|rancher desktop/i.test(daemon.OperatingSystem ?? "") ||
            Math.abs(host.memTotal - daemon.MemTotal) > daemon.MemTotal * 0.05
          )
            return fallback("the measurements do not identify the deployment daemon's host");
          const decision = decideCutover({
            incumbentRunning: previous.State.Running === true && !previous.State.Restarting,
            incumbentMounts,
            ports: config.ports,
            volumes,
            slug: config.slug,
            serviceName: config.serviceName,
            sharedOptIn: parseSharedVolumeOptIn(process.env[CUTOVER_SHARED_VOLUMES_ENV]),
            networkMode: config.namespaces?.network,
            pidMode: config.namespaces?.pid,
            hasDevices: Boolean(config.advanced?.gpus || config.advanced?.runtime),
            resources: config.resources,
            capacity: {
              availableCpuCores: daemon.NCPU * Math.max(0, 1 - host.cpu / 100),
              availableMemoryMb: host.memAvail / 1024 / 1024,
            },
          });
          if (decision.mode !== "overlap") return fallback(decision.reason);
          const staged = { ...config };
          this.stagedServices.add(staged);
          this.preparedVolumes.set(staged, resolved);
          return dockerServiceCutover(
            this.docker,
            group,
            staged,
            previous,
            buildNetworkAliases(config.serviceName, config.extraAliases),
            (id) => this.destroy(id),
          );
        })(),
        20_000,
        "Optional service overlap preflight timed out",
      );
    } catch (error) {
      observeCaughtError(error, "adapters/runtime/docker");
      return fallback("optional overlap prerequisites could not be verified");
    }
  }
  async prepareDeploymentVolumes(config: DeployConfig): Promise<void> {
    this.preparedVolumes.set(config, await this.deploymentVolumeBinds(config));
  }

  async prepareServiceVolumes(config: MultiServiceDeployConfig): Promise<void> {
    this.preparedVolumes.set(config, await this.serviceVolumeBinds(config));
  }

  private deploymentBinds(config: DeployConfig): Promise<string[]> {
    const prepared = this.preparedVolumes.get(config);
    return prepared ? Promise.resolve(prepared) : this.deploymentVolumeBinds(config);
  }

  protected async deploymentVolumeBinds(config: DeployConfig): Promise<string[]> {
    const binds = scopeVolumeBinds(
      config.slug || config.runtimeName || config.projectId,
      config.volumes ?? [],
      true,
    );
    const image = await this.inspectDeploymentImage(config.imageRef!);
    return resolveImageVolumeBinds(this.docker, binds, Object.keys(image.Config?.Volumes ?? {}), {
      projectId: config.projectId,
      workload: "app",
      ...(config.previousContainerId ? {
        previous: { containerId: isDockerReplicaRef(config.previousContainerId) && Object.keys(image.Config?.Volumes ?? {}).length ? await this.replicas.primary(config.previousContainerId, true) : config.previousContainerId },
      } : {}),
    });
  }

  /** Resolve service mounts before stopping the existing workload. */
  protected async serviceVolumeBinds(config: MultiServiceDeployConfig): Promise<string[]> {
    const image = await this.inspectDeploymentImage(config.image);
    return resolveImageVolumeBinds(
      this.docker,
      scopeVolumeBinds(config.slug, config.volumes, config.namespaceVolumes),
      Object.keys(image.Config?.Volumes ?? {}),
      {
        projectId: config.projectId,
        workload: config.serviceName,
        previous: {
          containerId: config.previousContainerId && isDockerReplicaRef(config.previousContainerId) && Object.keys(image.Config?.Volumes ?? {}).length
            ? await this.replicas.primary(config.previousContainerId, true)
            : config.previousContainerId ?? `openship-${config.slug}-${config.serviceName}`,
          serviceName: config.serviceName,
          required: Boolean(config.previousContainerId),
        },
      },
    );
  }

  /** A managed host can narrow container operations to its project. Local and
   * operator-owned Docker hosts retain their existing discovery semantics. */
  protected async assertContainerAccess(containerId: string): Promise<void> {
    void containerId;
  }

  /** Backup helpers use raw Docker APIs too. Managed hosts can enforce the same
   * project boundary before a helper reads environment, mounts or database data. */
  async assertBackupAccess(
    projectId: string,
    input: { containerId?: string | null; sources?: readonly string[] },
  ): Promise<void> {
    void projectId;
    void input;
  }

  protected networkLabels(slug: string): Record<string, string> {
    return { "openship.network": slug };
  }

  /** Scope inventory and events at the daemon, before transferring results. */
  protected containerLabelFilters(): string[] {
    return [];
  }

  /** Host transports may serialize port selection through container creation. */
  protected withDeploymentLock<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }

  async deploy(config: DeployConfig, onLog?: LogCallback): Promise<DeploymentResult> {
    await this.replicas.prepare(config);
    if ((config.replicas ?? 1) > 1) {
      return this.replicas.deploy(config, await this.deploymentPorts(config), onLog);
    }
    const log = onLog ?? (() => {});
    const imageRef = config.imageRef;
    if (!imageRef) {
      throw new Error("Docker deploy requires an imageRef (built image tag)");
    }
    await this.assertSwapSupported(config.resources);

    const containerName = config.replica ? replicaContainerName(config.replica.group, config.replica.index) : DockerRuntime.deploymentContainerName(config);

    // Environment variables — shared with runReleaseCommand, see deploymentContainerEnv.
    const { env, dropped } = deploymentContainerEnv(config);
    if (dropped.length > 0) {
      log({
        timestamp: new Date().toISOString(),
        level: "warn",
        message: droppedRuntimeEnvMessage(dropped),
      });
    }

    // Start command - if provided, split into Cmd array
    const labels = nodeOutputOptions({ stack: config.stack ?? "" }, ".")
      ? (await this.docker.getImage(imageRef).inspect()).Config?.Labels : undefined;
    const startCommand = imageStartCommand(labels, config.startCommand);
    const cmd = startCommand ? ["sh", "-c", startCommand] : undefined;

    const restartPolicy = resolveRestartPolicy(config.restartPolicy);

    // Persistent mounts. Each deploy creates a NEW container from a NEW image,
    // so anything the app wrote to its own filesystem is gone unless it lives on
    // a volume that outlives the container. Named volumes are project-scoped
    // through the same helper the multi-service path uses, so two projects can't
    // land on one daemon-level volume; bind mounts pass through.
    const scopedBinds = await this.deploymentBinds(config);
    const binds = scopedBinds.length > 0 ? scopedBinds : undefined;

    log({
      timestamp: new Date().toISOString(),
      message: `Creating container ${containerName} from ${imageRef}...\n`,
      level: "info",
    });
    if (binds) {
      log({
        timestamp: new Date().toISOString(),
        message: `Persistent storage: ${binds.join(", ")}\n`,
        level: "info",
      });
    }
    // State the caps in the build log. A silent 512 MB cap is how #333 hid: the
    // deploy reported ready while the container OOM-crash-looped, with nothing
    // anywhere saying a limit had been applied.
    log({
      timestamp: new Date().toISOString(),
      message: `Resource limits: ${describeResourceLimits(config.resources)}\n`,
      level: "info",
    });

    // Internal reachability (east-west): when an alias is set, join the project's
    // own `openship-<slug>` bridge network so another project explicitly linked to
    // this one (attachLinkedNetworks) can resolve it by name — the same DNS a
    // compose service gets. The alias existing is NOT public exposure: the network
    // is the project's boundary and stays empty until an explicit link joins a
    // consumer; loopback-only publishing below is untouched. Best-effort — a
    // network failure must not fail the deploy (the app still works via the edge).
    const aliasSlug = config.slug || config.runtimeName || config.projectId;
    let networkId: string | undefined;
    let aliases: string[] = [];
    if (config.networkAlias) {
      aliases = buildNetworkAliases(config.networkAlias, config.extraAliases);
      try {
        // ensureNetwork returns the network ID; the compose/service path also keys
        // EndpointsConfig + NetworkMode by the id, so mirror it here.
        networkId = await this.ensureNetwork(aliasSlug);
      } catch (err) {
        observeCaughtError(err, "adapters/runtime/docker");
        log({
          timestamp: new Date().toISOString(),
          message: `Warning: internal network setup failed (app still served via edge): ${
            err instanceof Error ? err.message : String(err)
          }\n`,
          level: "warn",
        });
      }
    }

    return this.withDeploymentLock<DeploymentResult>(async () => {
    const ports = await this.deploymentPorts(config);
    const container = await this.docker.createContainer({
      name: containerName,
      Image: imageRef,
      // Hostname mirrors the primary alias so the container's own $HOSTNAME and
      // its network name agree (matches the compose/service path).
      ...(networkId ? { Hostname: config.networkAlias } : {}),
      Cmd: cmd,
      Env: env,
      Labels: { ...this.labels({
        deploymentId: config.deploymentId,
        projectId: config.projectId,
        // Marks this single-app container as a network member so the label-scoped
        // reconcileNetworkMembership re-attaches it after an out-of-band network
        // rebuild, exactly like a compose service.
        ...(networkId ? { service: config.networkAlias } : {}),
      }), ...(config.replica ? { ...replicaLabels(config.replica), "openship.service": config.replica.serviceName } : {}) },
      // A worker exposes and publishes no port (#538-B); everything else exposes
      // its app port for the loopback publish below.
      ...(ports.length ? { ExposedPorts: Object.fromEntries(ports.map(({ port }) => [`${port}/tcp`, {}])) } : {}),
      ...(networkId
        ? { NetworkingConfig: { EndpointsConfig: { [networkId]: { Aliases: aliases } } } }
        : {}),
      HostConfig: {
        RestartPolicy: restartPolicy,
        LogConfig: DEFAULT_CONTAINER_LOG_CONFIG,
        Binds: binds,
        // Join the project's own bridge network as the primary network (mirrors
        // the compose path's NetworkMode: group.id). Egress + loopback publish are
        // unaffected; this only gives the container an in-network DNS identity.
        ...(networkId ? { NetworkMode: networkId } : {}),
        // Omitted entirely when the project has no cap (self-hosted default) —
        // see dockerResourceLimits. Never substitute a tier here.
        ...dockerResourceLimits(config.resources),
        // Publish on the LOOPBACK interface only — the edge (host process, or a
        // host-net OpenResty container) reaches it at 127.0.0.1:<hostPort>, and
        // it never faces the network. Binding 0.0.0.0 here would expose every
        // app directly, bypassing the edge's SSL/rate-limit/rules (and Docker's
        // iptables bypass ufw). A pinned `config.hostPort` (loopback-port route
        // strategy) is stable across redeploys; otherwise a random loopback port.
        // A worker (config.portless) binds no host port at all (#538-B).
        ...(!ports.length || config.replica
          ? {}
          : {
              PortBindings: Object.fromEntries(ports.map(({ port, hostIp, hostPort }) => [
                `${port}/tcp`, [{ HostIp: hostIp, HostPort: hostPort ? String(hostPort) : "" }],
              ])),
            }),
      },
    });

    await container.start();

    log({
      timestamp: new Date().toISOString(),
      message: `Container ${container.id.slice(0, 12)} started.\n`,
      level: "info",
    });

    return {
      deploymentId: config.deploymentId,
      containerId: container.id,
      status: "running",
    };
    });
  }

  /**
   * Start ONE replica of a runtime role (a worker or scheduler process) from the
   * deployment's image, next to the web container `deploy` starts.
   *
   * Mirrors `deploy` above: the image and its entrypoint (the role command runs
   * as `sh -c` exactly like a web start command), the env, the persistent
   * mounts, the restart policy, the resource caps, the log config and
   * membership of the project network, so a role reaches the same database and
   * volumes as the app it ships with.
   *
   * Deliberately NOT mirrored: any port (no PORT env, nothing exposed or
   * published, whatever `config.port` says: a role listens on nothing the edge
   * could route to) and the network identity (no alias, no hostname, no
   * `openship.service` label), so a role never answers to the web app's DNS
   * name and `reconcileNetworkMembership` never re-aliases it as the app. The
   * role's stop signal and grace period are set on the container itself so
   * Docker's own stop and remove honor them.
   */
  async deployRole(
    config: DeployConfig,
    role: Pick<StackRole, "name" | "command" | "stopSignal" | "stopGracePeriod">,
    replica: number,
    onLog?: LogCallback,
    opts?: { beforeStart?: (containerId: string) => Promise<void> },
  ): Promise<{ containerId: string }> {
    const log = onLog ?? (() => {});
    const imageRef = config.imageRef;
    if (!imageRef) {
      throw new Error("Docker role containers require an imageRef (built image tag)");
    }
    await this.assertSwapSupported(config.resources);
    if (!Number.isInteger(replica) || replica < 1) {
      throw new Error(`Role replica must be an integer >= 1, got ${replica}`);
    }

    const containerName = DockerRuntime.deploymentContainerName(config, {
      name: role.name,
      replica,
    });

    // The web container's env, minus PORT: a role binds no port. `portless` only
    // omits the generated value, so a project-set PORT is filtered here too, and
    // the bare "PORT" entry tells Docker to unset one inherited from the image's ENV.
    const { env: webEnv, dropped } = deploymentContainerEnv({ ...config, portless: true });
    const env = [...webEnv.filter((entry) => !entry.startsWith("PORT=")), "PORT"];
    if (dropped.length > 0) {
      log({
        timestamp: new Date().toISOString(),
        level: "warn",
        message: droppedRuntimeEnvMessage(dropped),
      });
    }

    const scopedBinds = await this.deploymentBinds(config);
    const binds = scopedBinds.length > 0 ? scopedBinds : undefined;

    log({
      timestamp: new Date().toISOString(),
      message: `Creating ${role.name} container ${containerName} (replica ${replica}) from ${imageRef}...\n`,
      level: "info",
    });
    if (binds) {
      log({
        timestamp: new Date().toISOString(),
        message: `Persistent storage: ${binds.join(", ")}\n`,
        level: "info",
      });
    }
    log({
      timestamp: new Date().toISOString(),
      message: `Resource limits: ${describeResourceLimits(config.resources)}\n`,
      level: "info",
    });

    // Join the project network so the role reaches what the app reaches, but
    // with no alias: only the web container answers to the network alias.
    // Best-effort, like deploy.
    let networkId: string | undefined;
    if (config.networkAlias) {
      try {
        networkId = await this.ensureNetwork(config.slug || config.runtimeName || config.projectId);
      } catch (err) {
        observeCaughtError(err, "adapters/runtime/docker");
        log({
          timestamp: new Date().toISOString(),
          message: `Warning: internal network setup failed for role ${role.name}: ${
            err instanceof Error ? err.message : String(err)
          }\n`,
          level: "warn",
        });
      }
    }

    return this.withDeploymentLock(async () => {
      const container = await this.docker.createContainer({
        name: containerName,
        Image: imageRef,
        Cmd: ["sh", "-c", role.command],
        // The image's probe targets the web process. Roles are portless and
        // receive their process/exec startup checks from the role rollout.
        Healthcheck: { Test: ["NONE"] },
        Env: env,
        Labels: {
          ...this.labels({ deploymentId: config.deploymentId, projectId: config.projectId }),
          [OPENSHIP_LABEL.role]: role.name,
        },
        ...toStopConfig({ stopSignal: role.stopSignal, stopGracePeriod: role.stopGracePeriod }),
        HostConfig: {
          RestartPolicy: resolveRestartPolicy(config.restartPolicy),
          LogConfig: DEFAULT_CONTAINER_LOG_CONFIG,
          Binds: binds,
          ...(networkId ? { NetworkMode: networkId } : {}),
          ...dockerResourceLimits(config.resources),
        },
      });

      try {
        // Joins linked networks before the process starts, like a release container.
        await opts?.beforeStart?.(container.id);
        await container.start();
      } catch (error) {
        // Nobody holds this id yet, so a container left here would be orphaned.
        try {
          await container.remove({ force: true });
        } catch (removeError) {
          observeCaughtError(removeError, "adapters/runtime/docker");
        }
        throw error;
      }

      log({
        timestamp: new Date().toISOString(),
        message: `Container ${container.id.slice(0, 12)} started.\n`,
        level: "info",
      });
      return { containerId: container.id };
    });
  }

  /**
   * Run one release command in a THROWAWAY container off the freshly-built
   * image, before anything is activated.
   *
   * A one-off container, not an exec into the running deployment: at this point
   * in the pipeline the new version isn't running yet and the old one is still
   * serving — `exec`ing there would run the new release's migrations inside the
   * OLD image, and a failure would take a healthy container down with it.
   *
   * Env / mounts / network mirror `deploy` above so a migration reaches the same
   * database and writes to the same volume the app will read from. Deliberately
   * NOT mirrored: the published port (a release command must never contend with
   * the running app for the loopback pin) and the restart policy (a one-off
   * command that exits non-zero must fail, not bounce).
   */
  async runReleaseCommand(
    config: DeployConfig,
    command: string,
    onLog: LogCallback,
    opts?: ReleaseCommandOptions,
  ): Promise<void> {
    if (!config.imageRef) {
      throw new Error("Release commands require an imageRef (built image tag)");
    }
    const deadline = releaseCommandDeadline(opts);
    const name = `openship-release-${config.deploymentId}-${randomUUID()}`;
    let container: Dockerode.Container | undefined;
    let creating = false;
    let finished = false;
    let stream: Readable | undefined;
    const sinks: Writable[] = [];

    // Cleanup has its own budget: the command's signal is already aborted on
    // cancellation. Remove anonymous scratch volumes; Docker preserves named
    // volumes and bind mounts shared with the application.
    const remove = async (target: Dockerode.Container) => {
      try {
        await withTimeout(target.remove({ force: true, v: true, abortSignal: AbortSignal.timeout(5_000) }),
          5_000, "Release container cleanup timed out");
      } catch (error) {
        observeCaughtError(error, "adapters/runtime/docker");
        if (!isDockerNotFoundError(error)) onLog({
          timestamp: new Date().toISOString(), level: "warn",
          message: `Could not confirm cleanup of release container ${name}: ${safeErrorMessage(error)}\n`,
        });
      }
    };

    try {
      deadline.signal.throwIfAborted();
      await this.assertSwapSupported(config.resources);
      const { env, dropped } = deploymentContainerEnv(config);
      if (dropped.length > 0) onLog({
        timestamp: new Date().toISOString(), level: "warn",
        message: droppedRuntimeEnvMessage(dropped),
      });
      const scopedBinds = await deadline.wait(() => this.deploymentBinds(config));
      const networkId = config.networkAlias
        ? await deadline.wait(() => this.ensureNetwork(
            config.slug || config.runtimeName || config.projectId, deadline.signal,
          ))
        : undefined;

      container = await deadline.wait(async () => {
        creating = true;
        const candidate = await this.docker.createContainer({
          name,
          Image: config.imageRef,
          Entrypoint: ["/bin/sh", "-c"],
          Cmd: [command],
          Env: env,
          Tty: false,
          // This is temporary build-session work, not an activated deployment.
          // Reuse builder ownership so cancellation/teardown can reclaim it and
          // deployment discovery cannot mistake a migration for the live app.
          Labels: this.labels({ sessionId: config.buildSessionId, projectId: config.projectId }),
          HostConfig: {
            Binds: scopedBinds.length > 0 ? scopedBinds : undefined,
            ...(networkId ? { NetworkMode: networkId } : {}),
            ...dockerResourceLimits(config.resources),
            LogConfig: DEFAULT_CONTAINER_LOG_CONFIG,
          },
          abortSignal: deadline.signal,
        });
        // A transport may deliver the create response after cancellation. The
        // caller has already unwound, so reclaim this late result here as well.
        if (finished) await remove(candidate);
        return candidate;
      });
      await deadline.wait(() => opts?.beforeStart?.(container!.id) ?? Promise.resolve());
      await deadline.wait(() => container!.start({ abortSignal: deadline.signal }));
      stream = await deadline.wait(async () => {
        const output = await container!.logs({
          stdout: true, stderr: true, follow: true, abortSignal: deadline.signal,
        }) as unknown as Readable;
        if (finished) output.destroy();
        return output;
      });

      // Use the shared streaming parser: a Docker header or a UTF-8 character
      // can straddle transport chunks. Retain only a bounded error tail.
      let tail = "";
      const streamDone = new Promise<void>((resolve, reject) => {
        const sink = (level: "info" | "warn") => {
          const decoder = new StringDecoder("utf8");
          const emit = (text: string, raw?: Buffer) => {
            tail = (tail + text).slice(-4000);
            if (text || raw?.length) onLog({
              timestamp: new Date().toISOString(), message: text, level,
              ...(raw ? { rawData: raw.toString("base64") } : {}),
            });
          };
          const output = new Writable({
            write(chunk: Buffer, _encoding, callback) {
              try { emit(decoder.write(chunk), chunk); callback(); }
              catch (error) {
                observeCaughtError(error, "adapters/runtime/docker"); callback(error as Error); }
            },
            final(callback) { emit(decoder.end()); callback(); },
          });
          output.on("error", reject);
          sinks.push(output);
          return output;
        };
        demuxDockerStream(stream!, sink("info"), sink("warn"), reject);
        stream!.once("end", () => { sinks.forEach(output => output.end()); resolve(); });
        stream!.once("close", () => {
          if (!stream!.readableEnded) reject(new Error("Release command log stream closed before completion"));
        });
      });
      // A log transport failure must also interrupt a still-running command.
      const [status] = await deadline.wait(() => {
        const completion = container!.wait({ abortSignal: deadline.signal }).then(async status => {
          await withTimeout(streamDone, 5_000, "Could not finish reading release command output");
          return status;
        });
        return Promise.all([completion, streamDone]);
      });
      if (status.StatusCode !== 0) {
        throw new Error(`Release command failed with exit code ${status.StatusCode}` +
          (tail.trim() ? `\n${tail.trim().slice(-1000)}` : ""));
      }
    } catch (error) {
      deadline.abort(error);
      throw error;
    } finally {
      finished = true;
      deadline.dispose();
      stream?.destroy();
      sinks.forEach(sink => sink.destroy());
      // The name lets us clean up even if the create response was lost.
      if (creating) await remove(container ?? this.docker.getContainer(name));
    }
  }

  /** Cloud overrides this inspection to check ownership on the same result. */
  protected async inspectStopTarget(containerId: string) {
    await this.assertContainerAccess(containerId);
    try {
      return await this.docker.getContainer(containerId).inspect();
    } catch (error) {
      if (isDockerNotFoundError(error)) return null;
      // Operator-owned Docker hosts can still attempt the stop without grace metadata.
      observeCaughtError(error, "adapters/runtime/docker");
      return undefined;
    }
  }

  async stop(containerId: string): Promise<void> {
    if (isDockerReplicaRef(containerId)) return this.replicas.stop(containerId);
    const inspected = await this.inspectStopTarget(containerId);
    if (inspected === null) return;
    // Pin the ID from inspection in case a name is reassigned during handover.
    const container = this.docker.getContainer(inspected?.Id ?? containerId);
    await gracefulStopBeforeRemoval(container, undefined, inspected && containerStopGraceSeconds(inspected));
  }

  async start(containerId: string): Promise<void> {
    if (isDockerReplicaRef(containerId)) return this.replicas.start(containerId);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    await container.start();
  }

  async restart(containerId: string): Promise<void> {
    if (isDockerReplicaRef(containerId)) return this.replicas.restart(containerId);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    await container.restart();
  }

  /** Runtime-only environment apply, retaining this container's exact image/config. */
  async applyEnvironment(
    containerId: string,
    environment: Record<string, string>,
    options: DockerEnvironmentOptions,
  ) {
    if (isDockerReplicaRef(containerId)) return this.replicas.applyEnvironment(containerId, environment, options);
    await this.assertContainerAccess(containerId);
    const filtered = splitRuntimeEnv(environment);
    const result = await applyDockerEnvironment(this.docker, containerId, Object.fromEntries(filtered.entries), options);
    if (filtered.dropped.length > 0) {
      result.warning = [result.warning, droppedRuntimeEnvMessage(filtered.dropped).trim()].filter(Boolean).join(" ");
    }
    return result;
  }

  /** An old database receipt is only authority for the exact, still untagged
   * registry artifact. Docker can untag a digest with another local alias. */
  async collectUnusedRegistryDigest(ref: string): Promise<boolean> {
    if (!isPinnedImageDigest(ref)) throw new Error("Registry cleanup requires an exact digest");
    try {
      const image = await this.inspectDeploymentImage(ref);
      if (!matchingRegistryDigest(ref, image.RepoDigests) ||
          image.RepoTags?.some(tag => tag !== "<none>:<none>" && canonicalRegistryDigest(tag) !== canonicalRegistryDigest(ref))) return false;
      const containers = await this.docker.listContainers({ all: true, filters: { ancestor: [image.Id] } });
      if (containers.length) return false;
      await this.removeImage(ref);
      return true;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isDockerNotFoundError(error)) return true;
      if ((error as { statusCode?: number }).statusCode === 409) return false;
      throw error;
    }
  }

  async removeImage(imageRef: string): Promise<void> {
    // A path is not an image. Guarding at the verb — not only at the callers that
    // classify — is what makes issue #640 unrepeatable: dockerode would happily
    // issue `DELETE /images//opt/openship/static/...`, whose failure is not a 404
    // and so is rethrown, failing a project teardown forever. Callers that can
    // hold either shape must route a path to destroy() instead.
    if (isArtifactPathRef(imageRef)) {
      throw new Error(
        `"${imageRef}" is a host directory, not an image reference — remove it with destroy().`,
      );
    }
    const image = this.docker.getImage(imageRef);
    try {
      // Cleanup must leave an image that a container still needs alone. The
      // engine's retained-artifact set is the first guard; Docker's conflict is
      // the backstop for containers created outside the recorded deployment.
      await image.remove({ force: false });
    } catch (err) {
      // Idempotent: swallow "not found" / 404 so partial-cleanup retries
      // don't re-fail on already-deleted images. Re-throw anything else
      // (permission denied, image in use by other tags, daemon down, ...).
      if (!isDockerNotFoundError(err)) throw err;
    }
  }

  async destroy(containerId: string): Promise<void> {
    if (isDockerReplicaRef(containerId)) return this.replicas.destroy(containerId);
    await this.assertContainerAccess(containerId);
    // An absolute-path id is a static build/release DIRECTORY on the host that
    // this runtime produced via buildStaticToHost — not a container.
    // getContainer().remove() would 404-no-op and leak the dir, so rm it via the
    // same transport buildStaticToHost used (SSH exec, else local fs).
    //
    // `removeManagedArtifact` owns the confinement AND the verification: it
    // refuses a path outside the managed tree, and it THROWS when the directory
    // survives the remove. Both were missing here, and the second one mattered
    // most — the old `.catch(() => {})` made an artifact destroy incapable of
    // failing, so teardown reported success over a directory still on disk.
    if (isArtifactPathRef(containerId)) {
      if ((this.transport.kind === "ssh" || this.transport.kind === "cloud")) {
        const executor = this.connectionOptions?.executor;
        // Falling through to node:fs on an SSH transport removed the path on the
        // ORCHESTRATOR's filesystem — the wrong machine — and reported success.
        // Every other ssh-only branch in this file throws for the same reason.
        if (!executor) {
          throw new Error(
            `Cannot remove ${containerId}: the SSH transport has no command executor, and ` +
              `removing it locally would delete the wrong machine's files.`,
          );
        }
        await removeManagedArtifact(executor, containerId);
        return;
      }
      await removeManagedArtifact(null, containerId);
      return;
    }
    await removeDockerContainer(this.docker, containerId, {
      assertAccess: (id) => this.assertContainerAccess(id),
    });
  }

  /**
   * Every container (running OR stopped) labeled for this project. Lets
   * project teardown reclaim orphans that have no DB row — e.g. a deploy
   * that started a container then failed during routing, or rows lost to
   * a crash. The `openship.project` label is stamped at create time
   * (see `labels()`), so this is authoritative for THIS docker host.
   */
  async listProjectContainerIds(projectId: string): Promise<string[]> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: [`openship.project=${projectId}`] },
    });
    return containers.map((c) => c.Id);
  }

  /**
   * Built images that belong to this project — the label `openship.project=<id>`
   * that `labels()` stamps on every FINAL build image. Base/third-party images
   * (postgres, redis, …) are PULLED, never labeled, so they can never appear
   * here — that label filter is the primary guardrail for the image GC, which
   * reconciles this on-host set against the DB keep-set. Includes untagged
   * (dangling) superseded finals: labels persist after the tag is removed.
   */
  async listProjectImages(
    projectId: string,
  ): Promise<
    Array<{ id: string; repoTags: string[]; buildId?: string; deploymentId?: string; size: number }>
  > {
    const images = await this.docker.listImages({
      filters: { label: [`openship.project=${projectId}`] },
    });
    return images.map((img) => ({
      id: img.Id,
      repoTags: (img.RepoTags ?? []).filter((t) => t && t !== "<none>:<none>"),
      buildId: img.Labels?.[OPENSHIP_LABEL.build],
      deploymentId: img.Labels?.[OPENSHIP_LABEL.deployment],
      size: img.Size ?? 0,
    }));
  }

  /**
   * Reclaim owned Cloud worker state OR native Docker Engine builder cache.
   *
   * Cloud never prunes the daemon's embedded builder. On fuse-overlayfs that
   * scan can exhaust dockerd memory, disrupting unrelated application management.
   * Cloud builds use isolated project workers; their collector checks ownership,
   * attachments and pending commands under the same lock as worker bootstrap.
   *
   * SSH uses the same managed collector; its legacy daemon state stays separate.
   * Native build cache belongs to the DAEMON, not to a project: intermediate records
   * do not reliably retain OpenShip's final-image labels. Callers therefore own
   * the host-wide policy (bounded automatic retention vs an explicit full
   * clear). Docker itself excludes records leased by an active build.
   *
   * dockerode 4.0.9's `pruneBuilder(opts)` silently discards `opts`, so use its
   * modem directly until upstream forwards the query parameters.
   */
  async pruneBuildCache(options: BuildCachePruneOptions = {}): Promise<BuildCachePruneResult> {
    options.abortSignal?.throwIfAborted();
    const keepStorageBytes = options.keepStorageBytes;
    if (
      keepStorageBytes !== undefined &&
      (!Number.isSafeInteger(keepStorageBytes) || keepStorageBytes < 0)
    ) {
      throw new RangeError("keepStorageBytes must be a non-negative safe integer");
    }

    const executor = this.managedBuildCacheExecutor();
    let managed: BuildCachePruneResult | undefined;
    if (executor) {
      if (Object.keys(options.filters ?? {}).length)
        throw new AppError(
          "Docker Engine cache filters cannot be applied to managed project caches.",
          400,
          this.connectionOptions?.transport === "cloud" || this.transport?.kind === "cloud"
            ? "CLOUD_BUILD_CACHE_FILTER_UNSUPPORTED" : "BUILD_CACHE_FILTER_UNSUPPORTED",
        );
      managed = await this.withBuildCacheLock(() => {
        options.abortSignal?.throwIfAborted();
        // Maintenance has a longer bounded scan window than the build path,
        // so caches deferred by a build can still be collected in the daily sweep.
        return this.pruneManagedBuildState(executor, {
          keepBytes: options.automaticRetention ? undefined : (keepStorageBytes ?? 0),
          measurementTimeoutMs: 120_000,
        });
      });
      // A trusted host may contain both native cache and private worker cache
      // from explicitly capped builds. Explicit maintenance must cover both;
      // automatic native retention stays with the Docker daemon's own GC.
      if (!this.nativeBuildPolicy() || options.automaticRetention) return managed;
    }

    const query: Record<string, boolean | number | Record<string, string[]>> = {
      all: options.all ?? false,
    };
    if (keepStorageBytes !== undefined) query["keep-storage"] = keepStorageBytes;
    if (options.filters && Object.keys(options.filters).length > 0) {
      query.filters = options.filters;
    }

    const raw = await new Promise<unknown>((resolve, reject) => {
      this.docker.modem.dial(
        {
          path: "/build/prune?",
          method: "POST",
          // `_body: {}` prevents docker-modem from serializing the query object
          // into an irrelevant POST body while preserving its normal query
          // encoding (including JSON-encoded filter maps).
          options: { _query: query, _body: {} },
          abortSignal: options.abortSignal,
          statusCodes: {
            200: true,
            500: "server error",
          },
        },
        (err, data) => {
          if (err) reject(err);
          else resolve(data);
        },
      );
    });

    const response = (raw ?? {}) as {
      CachesDeleted?: unknown;
      SpaceReclaimed?: unknown;
    };
    return {
      cachesDeleted: [...(managed?.cachesDeleted ?? []), ...(Array.isArray(response.CachesDeleted)
        ? response.CachesDeleted.filter((id): id is string => typeof id === "string")
        : [])],
      spaceReclaimed: (managed?.spaceReclaimed ?? 0) + (
        typeof response.SpaceReclaimed === "number" &&
        Number.isFinite(response.SpaceReclaimed) &&
        response.SpaceReclaimed >= 0
          ? response.SpaceReclaimed
          : 0),
    };
  }

  /**
   * Containers labeled for this deployment, with live state — the reconcile
   * read-back. `State` is dockerode's `running | exited | paused | ...`; map it
   * to ContainerStatus the same way getContainerInfo does. Absence is conveyed
   * by an EMPTY list (no container carries the label), which the reconciler
   * reads as drift for the expected services.
   */
  async listDeploymentContainers(
    deploymentId: string,
  ): Promise<Array<{ containerId: string; status: ContainerStatus; serviceName?: string }>> {
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: [`openship.deployment=${deploymentId}`] },
    });
    const groups = replicaMembersByGroup(containers);
    return containers.filter(c => !c.Labels?.[REPLICA_INDEX_LABEL] || c.Labels[REPLICA_INDEX_LABEL] === "0").map((c) => ({
      containerId: c.Labels?.[REPLICA_INDEX_LABEL] === "0" ? dockerReplicaRef(c.Labels[REPLICA_GROUP_LABEL]!) : c.Id,
      status: c.Labels?.[REPLICA_INDEX_LABEL] === "0"
        ? replicaInventoryStatus(c, groups.get(c.Labels[REPLICA_GROUP_LABEL]!) ?? [])
        : dockerContainerStatus(c.State ?? "", { statusLine: c.Status }),
      serviceName: c.Labels?.[OPENSHIP_LABEL.service],
    }));
  }

  // ── Rollback primitives (retention half only) ────────────────────────
  //
  // Docker deliberately does NOT implement `makeActive` — see the
  // "unitRestore" capability. A redeploy REMOVES the previous container
  // (loopback-port routing can't overlap two containers on one host
  // port), so there is no unit left to restart; the durable artifact is
  // the IMAGE. Restore therefore re-materializes the container through
  // the normal deploy step from the target's frozen snapshot + retained
  // image (modules/deployments/rollback/restore-plan.ts), which is the
  // only way env, published port, volumes, labels, network and routing
  // all come back correctly.
  //
  //   archive — `docker stop` (usually a no-op: the container is gone).
  //             The image stays tagged, retained by the rollback-window
  //             keep-set in modules/deployments/image-gc.
  //   purge   — `docker rm` (force) + `docker rmi`. Past this point an
  //             instant restore of this deployment is impossible and
  //             rollback degrades to a rebuild from its commit.

  async archive(deployment: DeploymentRef): Promise<void> {
    if (!deployment.containerId) return; // already archived (no container) or never deployed
    try {
      await this.stop(deployment.containerId);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      // already stopped — ignore
    }
  }

  async purge(deployment: DeploymentRef): Promise<void> {
    // Purge order: container first, then image — an image cannot be untagged
    // while a container references it.
    //
    // Neither failure is swallowed. `destroy` and `removeImage` already absorb
    // 404 / "no such container" internally, so replays stay idempotent and
    // anything reaching here is a real failure (permission denied, daemon down,
    // a dependent container). The caller reads a resolved purge as "the artifact
    // is gone" and clears `artifact_retained_at`, so a catch-all here records a
    // container or image still on the box as reclaimed — and it lies in the
    // direction that loses data, since a row that still HAS its image can still
    // be restored instantly.
    //
    // Both are attempted even when the first fails, so one stuck container does
    // not strand the image too.
    const failures: unknown[] = [];
    if (deployment.containerId) {
      await this.destroy(deployment.containerId).catch((err: unknown) => { observeCaughtError(err, "adapters/runtime/docker"); return failures.push(err); });
    }
    if (deployment.imageRef) {
      try {
        if (ownsBuiltImage(deployment.imageRef)) await this.removeImage(deployment.imageRef);
        else if (isPinnedImageDigest(deployment.imageRef) && !await this.collectUnusedRegistryDigest(deployment.imageRef)) {
          throw new AppError("A local tag or container still uses this registry image.", 409, "REGISTRY_IMAGE_STILL_REFERENCED");
        }
      } catch (error) {
        observeCaughtError(error, "adapters/runtime/docker");
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new Error(
        failures.map((err) => (err instanceof Error ? err.message : String(err))).join("; "),
      );
    }
  }

  /**
   * Inspect a container and return the names of its **named** volumes -
   * the ones that survive `container.remove()` and would otherwise leak.
   * Anonymous volumes are auto-removed with `{ v: true }` and don't need to
   * be enumerated. Bind mounts and tmpfs are skipped (the user manages them
   * outside our control). Returns [] only if the container is already gone;
   * transport and permission failures propagate so an explicit volume wipe
   * never destroys the last copy of its mount inventory.
   */
  async inspectNamedVolumes(containerId: string): Promise<string[]> {
    try {
      if (isDockerReplicaRef(containerId)) {
        const { members } = await this.replicas.members(containerId, true);
        const volumes = await mapConcurrent(members, 4, member => this.inspectNamedVolumes(member.Id));
        return [...new Set(volumes.flat())];
      }
      await this.assertContainerAccess(containerId);
      const container = this.docker.getContainer(containerId);
      const data = await container.inspect();
      const mounts = (data.Mounts ?? []) as Array<{ Type?: string; Name?: string }>;
      return mounts
        .filter((m) => m.Type === "volume" && typeof m.Name === "string" && m.Name.length > 0)
        .map((m) => m.Name as string);
    } catch (err) {
      if (isDockerNotFoundError(err)) return [];
      throw err;
    }
  }

  /** Remove a named volume by name. Already-gone is idempotent success. */
  async removeVolume(name: string): Promise<void> {
    try {
      const volume = this.docker.getVolume(name);
      await volume.remove({ force: true });
    } catch (err) {
      if (!isDockerNotFoundError(err)) throw err;
    }
  }

  // ── Docker discovery (label-agnostic) ────────────────────────────────────
  //
  // Unscoped runtimes enumerate the entire daemon, including unlabeled resources. Powers
  // "migrate an existing Docker deployment": read whatever already runs on a
  // server (a compose stack or hand-run containers) so it can be adopted as an
  // Openship project. Strictly read-only.

  /** Running and stopped containers visible to this runtime. Unscoped hosts
   * retain label-agnostic discovery for adopting existing applications. */
  async listAllContainers(): Promise<DockerContainerSummary[]> {
    const labels = this.containerLabelFilters();
    const containers = await this.docker.listContainers({
      all: true,
      ...(labels.length ? { filters: { label: labels } } : {}),
    });
    const groups = replicaMembersByGroup(containers);
    return containers.filter(c => !c.Labels?.[REPLICA_INDEX_LABEL] || c.Labels[REPLICA_INDEX_LABEL] === "0").map((c) => {
      const labels = c.Labels ?? {};
      const members = labels[REPLICA_INDEX_LABEL] === "0" ? groups.get(labels[REPLICA_GROUP_LABEL]!) ?? [] : undefined;
      const app = members?.[0] ?? c;
      // The list view already carries the network map, so the live-state read
      // gets each container's internal IP without an inspect round-trip.
      const ip = firstNetworkIp(c.NetworkSettings?.Networks);
      return {
        id: labels[REPLICA_INDEX_LABEL] === "0" ? dockerReplicaRef(labels[REPLICA_GROUP_LABEL]!) : c.Id,
        names: (c.Names ?? []).map((n) => n.replace(/^\//, "")),
        image: members ? labels[REPLICA_IMAGE_LABEL] ?? app.Image : app.Image,
        imageId: app.ImageID,
        state: members ? replicaInventoryStatus(c, members) : (c.State ?? "").toLowerCase().trim(),
        status: c.Status,
        labels,
        ports: (c.Ports ?? []).map((p) => ({
          privatePort: p.PrivatePort,
          ...(p.PublicPort ? { publicPort: p.PublicPort } : {}),
          type: (p.Type as string) ?? "tcp",
          ...(p.IP ? { ip: p.IP } : {}),
        })),
        mounts: (app.Mounts ?? []).map(normalizeDockerMount),
        ...(ip ? { ip } : {}),
        composeProject: labels["com.docker.compose.project"] || undefined,
        composeService: labels["com.docker.compose.service"] || undefined,
      };
    });
  }

  /** Full inspect of one container, normalized. Null if the container is gone. */
  async inspectContainer(id: string): Promise<DockerContainerDetail | null> {
    if (isDockerReplicaRef(id)) {
      const { anchor, members } = await this.replicas.members(id);
      const [detail, ingress] = await Promise.all([
        this.inspectContainer(members[0]!.Id),
        this.inspectContainer(anchor.Id),
      ]);
      return detail && ingress ? {
        ...detail, id,
        image: anchor.Config.Labels?.[REPLICA_IMAGE_LABEL] ?? detail.image,
        ports: ingress.ports,
        networks: ingress.networks,
        networkAddresses: ingress.networkAddresses,
      } : null;
    }
    await this.assertContainerAccess(id);
    let data: Dockerode.ContainerInspectInfo;
    try {
      data = await this.docker.getContainer(id).inspect();
    } catch (err) {
      if (isDockerNotFoundError(err)) return null;
      throw err;
    }
    const labels = data.Config?.Labels ?? {};
    const hc = data.Config?.Healthcheck;
    const rp = data.HostConfig?.RestartPolicy;
    const configFiles = labels["com.docker.compose.project.config_files"];
    let gpu: ComposeGpuConfig | undefined;
    let gpuImportError: string | undefined;
    try {
      gpu = inspectGpuConfig(data.HostConfig);
    } catch (error) {
      // diagnostics-ignore: a replay limitation is metadata for adoption, not a failed inspection.
      if (!(error instanceof ValidationError)) throw error;
      gpuImportError = error.message;
    }
    return {
      id: data.Id,
      name: (data.Name ?? "").replace(/^\//, ""),
      image: data.Config?.Image ?? data.Image,
      imageId: data.Image,
      state: (data.State?.Status ?? "").toLowerCase().trim() || "unknown",
      command: toStringArray(data.Config?.Cmd),
      entrypoint: toStringArray(data.Config?.Entrypoint),
      env: data.Config?.Env ?? [],
      workingDir: data.Config?.WorkingDir || undefined,
      labels,
      restart: rp?.Name ? { name: rp.Name, maximumRetryCount: rp.MaximumRetryCount } : undefined,
      networks: Object.keys(data.NetworkSettings?.Networks ?? {}),
      networkAddresses: Object.values(data.NetworkSettings?.Networks ?? {}).flatMap((network) =>
        [network.IPAddress, network.GlobalIPv6Address].filter((ip): ip is string => Boolean(ip)),
      ),
      mounts: (data.Mounts ?? []).map(normalizeDockerMount),
      ports: normalizeInspectPorts(data),
      healthcheck: hc
        ? {
            test: hc.Test,
            interval: hc.Interval,
            timeout: hc.Timeout,
            retries: hc.Retries,
            startPeriod: hc.StartPeriod,
          }
        : undefined,
      resources: inspectResourceLimits(data.HostConfig),
      gpu,
      ...(data.HostConfig?.ShmSize && { shmSize: data.HostConfig.ShmSize }),
      ...(gpuImportError && { gpuImportError }),
      composeProject: labels["com.docker.compose.project"] || undefined,
      composeService: labels["com.docker.compose.service"] || undefined,
      composeConfigFiles: configFiles
        ? configFiles
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
      composeWorkingDir: labels["com.docker.compose.project.working_dir"] || undefined,
    };
  }

  /** The image's baked-in default env (Config.Env). Discovery subtracts these
   *  from a container's env so only user-set vars are imported, not the dozen
   *  defaults a base image (postgres, node, …) ships with. [] if unavailable. */
  async inspectImageEnv(ref: string, options?: { required?: boolean }): Promise<string[]> {
    try {
      const data = await this.docker.getImage(ref).inspect();
      return data.Config?.Env ?? [];
    } catch (error) {
      if (options?.required) throw error;
      return [];
    }
  }

  /** The image's baked-in default CMD (exec-form tokens). Used by migration to
   *  drop a container's `command` when it merely restates the image default —
   *  re-specifying it (and wrapping in `sh -c`) defeats entrypoints that drop
   *  privileges by argv (postgres refuses to run as root otherwise). */
  async inspectImageCmd(ref: string): Promise<string[]> {
    try {
      const data = await this.docker.getImage(ref).inspect();
      return data.Config?.Cmd ?? [];
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      return [];
    }
  }

  /**
   * Ensure an image is present, pulling it if missing. THE single image-pull
   * path — reused by the deploy pipeline and the backup/migration executor so
   * connectivity lives in one place.
   *
   * Over an SSH transport the pull runs as a blocking `docker pull` through the
   * command executor, NOT dockerode's `pull` + `modem.followProgress`: the
   * progress stream tunneled over the SSH docker socket never emits `end`, so
   * followProgress hangs forever (this was the cross-server migration stall).
   * A local socket has no such issue, so it keeps the native dockerode pull.
   */
  async pullImage(ref: string, opts?: { force?: boolean; signal?: AbortSignal; logger?: BuildLogger }): Promise<void> {
    opts?.signal?.throwIfAborted();
    if (!opts?.force) {
      try {
        await this.docker.getImage(ref).inspect();
        return; // already present
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* missing → pull below */
      }
    }
    // force → skip the present-check and always pull the tag, so a moved
    // mutable tag (:latest/:1) rolls forward on an "update" deploy.
    const executor = this.connectionOptions?.executor;
    // dockerode does not read `~/.docker/config.json` the way the CLI does, so this pull
    // went out anonymous on a `docker login`-ed host and every private-image deploy failed
    // with an unauthorized manifest fetch (#581). Resolved per pull rather than cached: a
    // credential can be added while the API is running, and a stale "none" would outlive it.
    //
    // The INJECTED resolver wins — that is Openship's own credential store, which works on
    // every install shape and every target. The host config is the fallback, and only when
    // no resolver was supplied at all: an org that manages its registries in Openship
    // should not have a stray `docker login` on the box quietly override it.
    const authconfig = executor ? undefined : this.connectionOptions?.resolveRegistryAuth
      ? await this.connectionOptions.resolveRegistryAuth(ref)
      : await resolveDockerAuth(ref);
    try {
      if (executor) {
        await this.runRemoteRegistryCommand("pull", ref, opts?.signal, opts?.logger);
        return;
      }
      const pull = async (anonymous: boolean) => {
        const signal = opts?.signal;
        signal?.throwIfAborted();
        const stream = await this.docker.pull(ref, {
          ...(!anonymous && authconfig ? { authconfig } : {}),
          ...(signal ? { abortSignal: signal } : {}),
        });
        // Dockerode passes the signal to the request. Its streaming response
        // also needs to be destroyed when a pull is cancelled after headers.
        await new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(
            signal ? addAbortSignal(signal, stream as Readable) : stream,
            (err) => (err ? reject(err) : resolve()),
          );
        });
        signal?.throwIfAborted();
      };
      if (authconfig) await pullWithAnonymousFallback(pull,
        () => opts?.logger?.log("Registry login was rejected; retrying public image access without credentials.\n", "warn"), opts?.signal);
      else await pull(true);
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      const accessError = registryAccessError(ref, err);
      if (accessError) throw accessError;
      if (executor) throw err;
      observeCaughtError(err, "adapters/runtime/docker");
      // Name the registry and KEEP the daemon's reason. The credential we sent is
      // never echoed back in a pull error, while the reason is the only thing that
      // separates "manifest unknown" from "unauthorized" from "no space left on
      // device" — collapsing all of them into one generic sentence makes every failed
      // pull undiagnosable, which is a worse outcome than the one being guarded
      // against. `resolveDockerAuth` is deliberately OUTSIDE this catch: its own error
      // is already redacted and actionable, and must not be relabelled a pull failure.
      throw new Error(
        `Failed to pull ${ref} from ${registryForImage(ref)}: ${safeErrorMessage(err)}`,
      );
    }
  }

  protected async inspectDeploymentImage(ref: string) {
    return this.docker.getImage(ref).inspect();
  }

  /** Strict preparation for a deployment cohort; activation uses the frozen ref. */
  async prepareDeploymentImage(ref: string, options: DockerImagePreparationOptions = {}) {
    return prepareDockerImage(ref, options, {
      inspect: image => this.inspectDeploymentImage(image),
      pull: (image, intent) => this.pullImage(image, { ...intent,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
      }),
    });
  }

  /** Is this image tag present on THIS daemon? Distinguishes a locally-built
   *  image (must be transferred cross-server) from a registry tag (the target
   *  just pulls it). */
  async imageExistsLocally(ref: string): Promise<boolean> {
    const executor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;
    if (executor) {
      const out = await executor
        .exec(`docker image inspect ${sq(ref)} >/dev/null 2>&1 && echo yes || true`)
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return ""; });
      return out.trim() === "yes";
    }
    try {
      await this.docker.getImage(ref).inspect();
      return true;
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      return false;
    }
  }

  /**
   * Stream `docker save <ref>` OUT of this daemon as a Readable — the source
   * half of a cross-server image move. No extra compression: image layers are
   * already gzip-compressed, so re-compressing burns CPU for ~nothing.
   *
   * Over SSH the save runs as a native `docker save` through the raw command
   * channel (rawExec) — the same reason pullImage/build avoid dockerode over the
   * tunnel: a streamed dockerode body over the streamlocal bridge is unreliable.
   * Cloud uses the flow-controlled Docker binary bridge: command-output SSE can
   * disconnect during a slow transfer. Local socket / TCP use the same API.
   */
  async saveImage(
    ref: string,
  ): Promise<{ stdout: Readable; awaitExit: Promise<{ code: number; stderr: string }> }> {
    const executor = this.transport.kind === "ssh" ? this.connectionOptions?.executor : null;
    if (executor?.rawExec) {
      const { stdout, stderr, onClose } = await executor.rawExec(`docker save ${sq(ref)}`);
      let stderrBuf = "";
      stderr.on("data", (c: Buffer) => {
        stderrBuf += c.toString();
        if (stderrBuf.length > 16 * 1024) stderrBuf = stderrBuf.slice(-16 * 1024);
      });
      stderr.resume();
      return { stdout, awaitExit: onClose.then((code) => ({ code, stderr: stderrBuf.trim() })) };
    }
    const stdout = (await this.docker.getImage(ref).get()) as unknown as Readable;
    const awaitExit = new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      stdout.on("end", () => resolve({ code: 0, stderr: "" }));
      stdout.on("error", reject);
    });
    return { stdout, awaitExit };
  }

  /**
   * Load an image tar (a `docker save` stream) INTO this daemon — the target
   * half of a cross-server image move. Over SSH the tar streams into a native
   * `docker load` stdin (execWithInput); local socket / TCP use dockerode's
   * loadImage. Throws on a non-zero load. Returns the reference `docker load`
   * reported ("Loaded image( ID)?: <ref>") so the caller can retag: a
   * save-by-id load is untagged AND restores under the CONFIG image id, which
   * differs from the source ref — tagging by the source id would fail.
   */
  async loadImage(body: Readable): Promise<string | undefined> {
    const executor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;
    if (executor?.execWithInput) {
      const { code, stderr, stdout } = await executor.execWithInput(`docker load`, body);
      if (code !== 0)
        throw new Error(`docker load exited ${code}${stderr ? `: ${stderr.slice(0, 500)}` : ""}`);
      return parseLoadedImageRef(stdout);
    }
    const stream = await this.docker.loadImage(body);
    let loadOutput = "";
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(
        stream as NodeJS.ReadableStream,
        (err) => (err ? reject(err) : resolve()),
        (ev: { stream?: string }) => {
          if (ev?.stream) loadOutput += ev.stream;
        },
      );
    });
    return parseLoadedImageRef(loadOutput);
  }

  /**
   * Apply a tag to an image (`docker tag <source> <target>`). Used after a
   * save-by-ID / load: `docker save <id>` loads UNTAGGED, so the target daemon
   * needs the original tag re-applied — the adopted service's deploy `imageRef`
   * is that tag. `source` is typically the sha id, `target` the tag. Idempotent.
   */
  async tagImage(source: string, target: string): Promise<void> {
    if (source === target) return;
    const executor = (this.transport.kind === "ssh" || this.transport.kind === "cloud") ? this.connectionOptions?.executor : null;
    if (executor) {
      await executor.exec(`docker tag ${sq(source)} ${sq(target)}`);
      return;
    }
    // dockerode tag wants repo + optional tag split.
    const [repo, tag] = target.includes(":")
      ? [target.slice(0, target.lastIndexOf(":")), target.slice(target.lastIndexOf(":") + 1)]
      : [target, undefined];
    await this.docker.getImage(source).tag({ repo, ...(tag ? { tag } : {}) });
  }

  /** The same bounded host path for pulls and pushes, with one disposable
   * registry credential. Docker progress streams over SSH may never end. */
  private async runRemoteRegistryCommand(action: "pull" | "push", ref: string, signal?: AbortSignal, logger?: BuildLogger): Promise<string> {
    const executor = this.connectionOptions!.executor!;
    const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10 * 60_000)]);
    const attempt = async (anonymous: boolean): Promise<string> => {
      const auth = anonymous ? undefined : await this.connectionOptions?.resolveRegistryAuth?.(ref);
      // An empty config also excludes the target's saved Docker login and helpers.
      const config = anonymous ? '{"auths":{}}' : auth ? dockerConfigJsonFor(auth) : null;
      const dir = `/tmp/openship-${action}-${randomUUID()}`;
      let ownsDirectory = false;
      const execute = async (command: string) => {
        if (!logger || typeof executor.streamExec !== "function")
          return executor.exec(command, { timeout: 10 * 60_000 });
        const result = await executor.streamExec(command, logger.callback, { signal: bounded });
        if (result.code !== 0) throw new Error(`Docker ${action} failed (exit ${result.code}): ${result.output.slice(-2000)}`);
        return result.output;
      };
      const run = async () => {
        bounded.throwIfAborted();
        // Without a saved credential, preserve the target's own Docker login.
        if (!config) return execute(`docker ${action} ${sq(ref)}`);
        // Credentials go through file writes, never process arguments. Creation
        // is exclusive and private; cleanup also runs after interruption.
        await executor.exec(`mkdir -m 700 ${sq(dir)}`);
        ownsDirectory = true;
        await executor.writeFile(`${dir}/config.json`, config);
        await executor.exec(`chmod 600 ${sq(dir)}/config.json`);
        bounded.throwIfAborted();
        return execute(
          `DOCKER_CONFIG=${sq(dir)} docker ${action} ${sq(ref)}; rc=$?; rm -rf ${sq(dir)}; exit $rc`,
        );
      };
      try {
        return executor.runWithAbortSignal
          ? await executor.runWithAbortSignal(bounded, run)
          : await run();
      } finally {
        if (ownsDirectory) {
          const cleanup = () => executor.exec(`rm -rf ${sq(dir)}`, { timeout: 10_000 });
          await (executor.runWithAbortSignal
            ? executor.runWithAbortSignal(AbortSignal.timeout(10_000), cleanup)
            : cleanup()).catch((diagnosticFailure) => {
              observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
            });
        }
      }
    };
    return action === "pull"
      ? pullWithAnonymousFallback(attempt,
          () => logger?.log("Registry login was rejected; retrying public image access without credentials.\n", "warn"), bounded)
      : attempt(false);
  }

  /** Publish a source build once; cluster nodes consume the immutable digest. */
  async publishImage(source: string, target: string, signal?: AbortSignal): Promise<string> {
    const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10 * 60_000)]);
    bounded.throwIfAborted();
    await this.tagImage(source, target);
    let publishedDigest: string | undefined;
    if (this.connectionOptions?.executor) {
      const output = await this.runRemoteRegistryCommand("push", target, bounded);
      publishedDigest = /\bdigest:\s*(sha256:[a-f0-9]{64})\b/.exec(output)?.[1];
    } else {
      const authconfig = this.connectionOptions?.resolveRegistryAuth
        ? await this.connectionOptions.resolveRegistryAuth(target)
        : await resolveDockerAuth(target);
      const stream = await this.docker.getImage(target).push({ ...(authconfig ? { authconfig } : {}), abortSignal: bounded }) as import("node:stream").Readable;
      const abort = () => stream.destroy(new Error(bounded.reason?.name === "TimeoutError" ? "Image publication timed out" : "Image publication cancelled"));
      bounded.addEventListener("abort", abort, { once: true });
      if (bounded.aborted) abort();
      try {
        await new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(stream, (error: Error | null) => error ? reject(error) : resolve(), (event: { error?: string; aux?: { Digest?: string } }) => {
            if (event.aux?.Digest) publishedDigest = event.aux.Digest;
          });
        });
      } finally { bounded.removeEventListener("abort", abort); stream.destroy(); }
    }
    bounded.throwIfAborted();
    const repository = target.slice(0, target.lastIndexOf(":"));
    const resolved = publishedDigest && /^sha256:[a-f0-9]{64}$/.test(publishedDigest)
      ? `${repository}@${publishedDigest}` : await this.resolveImageDigest(target);
    if (!resolved?.startsWith(`${repository}@sha256:`) || !/@sha256:[a-f0-9]{64}$/.test(resolved)) throw new Error("The registry did not confirm this release's image digest.");
    return resolved;
  }

  /** Every named volume on the host. */
  async listAllVolumes(): Promise<DockerVolumeInfo[]> {
    const res = await this.docker.listVolumes();
    return (res?.Volumes ?? []).map((v) => ({
      name: v.Name,
      driver: v.Driver,
      mountpoint: v.Mountpoint,
      labels: v.Labels ?? {},
      composeProject: v.Labels?.["com.docker.compose.project"] || undefined,
    }));
  }

  /** Every network on the host. */
  async listAllNetworks(): Promise<DockerNetworkInfo[]> {
    const nets = await this.docker.listNetworks();
    return nets.map((n) => ({
      id: n.Id,
      name: n.Name,
      driver: n.Driver,
      labels: n.Labels ?? {},
      composeProject: n.Labels?.["com.docker.compose.project"] || undefined,
    }));
  }

  // ── Observability ──────────────────────────────────────────────────────

  async getContainerInfo(containerId: string): Promise<ContainerInfo> {
    if (isDockerReplicaRef(containerId)) return this.replicas.info(containerId);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    let data: Dockerode.ContainerInspectInfo;
    try {
      data = await container.inspect();
    } catch (err) {
      // ABSENT: the daemon has no such container — it was removed out-of-band.
      // Report `missing` (drift) rather than throwing; a genuine connection
      // failure (unreachable host) is NOT 404 and still propagates so callers
      // can tell "gone" from "can't reach".
      if (isDockerNotFoundError(err)) {
        return { containerId, status: "missing" };
      }
      throw err;
    }

    const status = dockerContainerStatus(data.State.Status ?? "", {
      running: data.State.Running,
      paused: data.State.Paused,
      restarting: data.State.Restarting,
      health: data.State.Health?.Status,
    });

    const startedAt = data.State.StartedAt;
    const uptimeSeconds =
      startedAt && status === "running"
        ? Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000)
        : undefined;

    const { ip, hostPort, hostPortByContainerPort } = extractNetworkInfo(data);
    const limits = inspectResourceLimits(data.HostConfig);

    return {
      containerId,
      status,
      imageId: data.Image,
      ip,
      hostPort,
      ...(hostPortByContainerPort ? { hostPortByContainerPort } : {}),
      uptimeSeconds: uptimeSeconds && uptimeSeconds > 0 ? uptimeSeconds : undefined,
      resources: {
        cpuCores: limits?.cpuCores ?? 0,
        memoryMb: limits?.memoryMb ?? 0,
        ...(limits?.swapDisabled && { swapDisabled: true }),
      },
    };
  }

  /**
   * One stabilization reading for the post-deploy watch. Unlike
   * `getContainerInfo` this keeps `restarting` distinct and carries
   * `RestartCount` / `ExitCode` / health — the only fields that separate a
   * container that is UP from one that is bouncing. A vanished container is a
   * `missing` sample (not a throw): that is a verdict, not a transport error.
   */
  async sampleStability(containerId: string): Promise<ContainerStabilitySample> {
    if (isDockerReplicaRef(containerId)) return this.replicas.stability(containerId);
    await this.assertContainerAccess(containerId);
    let data: Dockerode.ContainerInspectInfo;
    try {
      data = await this.docker.getContainer(containerId).inspect();
    } catch (err) {
      if (isDockerNotFoundError(err)) {
        return {
          state: "missing",
          exitCode: null,
          restartCount: 0,
          health: null,
          errorLine: null,
          oomKilled: false,
          restartPolicy: null,
        };
      }
      throw err;
    }

    return stabilitySampleFromDockerInspect(data);
  }

  /**
   * Host-wide container event subscription (`GET /events`, filtered server-side).
   *
   * Runs on a DEDICATED dockerode instance rather than `this.docker`, for two
   * reasons that both bite silently:
   *   1. docker-modem applies its per-instance `timeout` as an *inactivity*
   *      `req.setTimeout` on every request, streams included (modem.js) — and the
   *      SSH transport sets 600s, TCP 30s. A quiet box would have its event
   *      stream destroyed on a schedule. `timeout: 0` opts out — and the connect gets
   *      its own bound instead (`EVENT_CONNECT_TIMEOUT_MS`), as a real abort rather
   *      than a promise walked away from, since docker-modem 5 forwards an
   *      `abortSignal` to the underlying request.
   *   2. The details come from `daemonConnectionFrom` (the modem the runtime is
   *      already talking to) and NOT from a second `transport.establish()`: the
   *      SSH branch mints a new bridge per call while `close()` only closes the
   *      latest, so re-establishing would leak one per subscription.
   *
   * No `since` cursor: the consumer re-reads state on every (re)connect anyway,
   * which covers gaps the daemon has nothing left to replay for (box reboot).
   */
  async watchContainerEvents(handlers: {
    onEvent: (event: ContainerLifecycleEvent) => void;
    onClose: (err: Error | null) => void;
  }): Promise<() => void> {
    const conn = daemonConnectionFrom(this.docker);
    const events = new Dockerode({
      socketPath: conn.socketPath,
      host: conn.host,
      port: conn.port,
      protocol: conn.protocol,
      ca: conn.ca,
      cert: conn.cert,
      key: conn.key,
      timeout: 0,
    } as Dockerode.DockerOptions);

    const opening = new AbortController();
    let openTimedOut = false;
    const openDeadline = setTimeout(() => {
      openTimedOut = true;
      opening.abort();
    }, EVENT_CONNECT_TIMEOUT_MS);
    (openDeadline as unknown as { unref?: () => void }).unref?.();

    let stream: NodeJS.ReadableStream;
    const labels = this.containerLabelFilters();
    try {
      stream = (await events.getEvents({
        filters: {
          type: ["container"],
          event: [...CONTAINER_EVENT_ACTIONS],
          ...(labels.length ? { label: labels } : {}),
        },
        // Not in @types/dockerode's GetEventsOptions, but docker-modem 5 reads it
        // (modem.js: `optionsf.signal = options.abortSignal`).
        abortSignal: opening.signal,
      } as Dockerode.GetEventsOptions)) as unknown as NodeJS.ReadableStream;
    } catch (err) {
      observeCaughtError(err, "adapters/runtime/docker");
      // The abort surfaces as a generic AbortError; say what actually happened.
      throw openTimedOut
        ? new Error(
            `no answer from the docker event stream within ${Math.round(
              EVENT_CONNECT_TIMEOUT_MS / 1000,
            )}s`,
          )
        : err;
    } finally {
      // Disarmed once the stream is up: from here on the subscription is long-lived
      // and `destroy()` below is what ends it.
      clearTimeout(openDeadline);
    }

    let closed = false;
    /** Fire onClose at most once, and never after cleanup. */
    const finish = (err: Error | null) => {
      if (closed) return;
      closed = true;
      handlers.onClose(err);
    };

    let buffer = "";
    stream.on("data", (chunk: Buffer) => {
      if (closed) return;
      buffer += chunk.toString("utf-8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = parseContainerEventLine(line);
        if (event) handlers.onEvent(event);
      }
    });
    stream.on("error", (err: Error) => { observeCaughtError(err, "adapters/runtime/docker"); return finish(err); });
    stream.on("close", () => finish(null));
    stream.on("end", () => finish(null));

    return () => {
      if (closed) return;
      closed = true;
      (stream as unknown as { destroy?: () => void }).destroy?.();
    };
  }

  async getRuntimeLogs(containerId: string, tail?: number): Promise<LogEntry[]> {
    if (isDockerReplicaRef(containerId)) return this.replicas.logs(containerId, tail);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    const buffer = await container.logs({
      stdout: true,
      stderr: true,
      timestamps: true,
      tail: tail ?? 200,
    });

    const raw = stripDockerHeaders(buffer);

    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const { timestamp, message } = parseTimestampedLine(line);
        return { timestamp, message, level: parseLogLevel(message) };
      });
  }

  async streamRuntimeLogs(
    containerId: string,
    onLog: LogCallback,
    opts?: RuntimeLogStreamOptions,
  ): Promise<() => void> {
    if (isDockerReplicaRef(containerId)) return this.replicas.stream(containerId, onLog, opts);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    // Framing is a container property, not something to guess from log contents.
    const tty = (await container.inspect()).Config?.Tty === true;
    const stream = (await container.logs({
      stdout: true,
      stderr: true,
      timestamps: true,
      follow: true,
      tail: opts?.tail ?? 100,
    })) as unknown as NodeJS.ReadableStream;

    let destroyed = false;
    let ended = false;
    const stop = () => {
      (stream as Readable).destroy();
      stdout.sink.destroy();
      stderr.sink.destroy();
    };
    const notifyEnd = (error?: Error) => {
      if (destroyed || ended) return;
      ended = true;
      stop();
      opts?.onEnd?.(error);
    };
    const emitLine = (line: string) => {
      if (!line || destroyed || ended) return;
      const { timestamp, message } = parseTimestampedLine(line);
      onLog({ timestamp, message, level: parseLogLevel(message) });
    };
    // stdout and stderr are independent byte streams: neither UTF-8 decoder state
    // nor partial lines can be shared, even when Docker interleaves their frames.
    const lineSink = () => {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          if (!destroyed && !ended) {
            pending += decoder.write(chunk);
            const lines = pending.split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) emitLine(line);
          }
          done();
        },
      });
      sink.on("error", notifyEnd);
      return {
        sink,
        flush() {
          emitLine(pending + decoder.end());
          pending = "";
        },
      };
    };
    const stdout = lineSink();
    const stderr = lineSink();
    if (tty) {
      stream.pipe(stdout.sink);
    } else {
      // Reuse the bounded parser used by attach/exec. In particular, do not
      // reinterpret malformed frames as text or silently discard a truncated tail.
      demuxDockerStream(stream, stdout.sink, stderr.sink, notifyEnd);
    }
    stream.on("end", () => {
      if (destroyed || ended) return;
      stdout.flush();
      stderr.flush();
      notifyEnd();
    });
    stream.on("error", notifyEnd);
    stream.on("close", () => notifyEnd(new Error("Runtime log connection closed before completion")));

    return () => {
      if (destroyed) return;
      destroyed = true;
      stop();
    };
  }

  async getUsage(containerId: string): Promise<ResourceUsage> {
    if (isDockerReplicaRef(containerId)) return this.replicas.usage(containerId);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    const stats = await container.stats({ stream: false });

    const cpuDelta =
      stats.cpu_stats.cpu_usage.total_usage - stats.precpu_stats.cpu_usage.total_usage;
    const systemDelta = stats.cpu_stats.system_cpu_usage - stats.precpu_stats.system_cpu_usage;
    const numCpus = stats.cpu_stats.online_cpus || 1;
    const cpuPercent = systemDelta > 0 ? (cpuDelta / systemDelta) * numCpus * 100 : 0;

    const memoryMb = (stats.memory_stats.usage ?? 0) / (1024 * 1024);

    let networkRxBytes = 0;
    let networkTxBytes = 0;
    if (stats.networks) {
      for (const iface of Object.values(stats.networks)) {
        networkRxBytes += iface.rx_bytes ?? 0;
        networkTxBytes += iface.tx_bytes ?? 0;
      }
    }

    let diskBytes = 0;
    if (stats.blkio_stats?.io_service_bytes_recursive) {
      for (const entry of stats.blkio_stats.io_service_bytes_recursive) {
        diskBytes += entry.value ?? 0;
      }
    }
    const diskMb = diskBytes / (1024 * 1024);

    return {
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      memoryMb: Math.round(memoryMb * 100) / 100,
      diskMb: Math.round(diskMb * 100) / 100,
      networkRxBytes,
      networkTxBytes,
    };
  }

  // ── Network ────────────────────────────────────────────────────────────

  async getContainerIp(containerId: string): Promise<string | null> {
    if (isDockerReplicaRef(containerId)) return (await this.replicas.info(containerId)).ip ?? null;
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    const data = await container.inspect();

    for (const net of Object.values(data.NetworkSettings.Networks ?? {})) {
      if (net.IPAddress) return net.IPAddress;
    }
    return null;
  }

  /**
   * Open an interactive PTY shell inside a deployed container. Powers
   * the in-dashboard service terminal — see apps/api/src/modules/service-terminal/.
   *
   * Wire-up: dockerode's `container.exec({Tty: true, AttachStdin: true,
   * AttachStdout: true, AttachStderr: true})` returns an Exec handle.
   * Starting it with `{hijack: true, stdin: true}` gives a single bi-
   * directional Duplex carrying TTY bytes in both directions (when Tty
   * is true, stderr is merged into stdout — exactly what xterm expects).
   *
   * The returned ShellSession matches SshExecutor.openShell so the
   * websocket bridge in service-terminal.controller.ts is identical
   * across Docker + Cloud + SSH callers.
   */
  async openServiceShell(containerId: string, opts?: ShellOptions): Promise<ShellSession> {
    if (isDockerReplicaRef(containerId)) containerId = await this.replicas.primary(containerId);
    await this.assertContainerAccess(containerId);
    const container = this.docker.getContainer(containerId);
    const cols = clampShellWindow(opts?.cols, 80, 1, 1000);
    const rows = clampShellWindow(opts?.rows, 24, 1, 500);
    const term = opts?.term || "xterm-256color";

    // Probe shell availability: prefer bash, fall back to sh. Both
    // are safe to invoke as `cmd -c env-prefix exec target-shell` so
    // the chosen shell ends up as PID 1 of the exec (clean exit
    // semantics — closing stdin from the WS terminates the shell).
    const inspect = await container.inspect().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return null; });
    if (!inspect?.State.Running) {
      throw new Error(
        `Container ${containerId} is not running (status: ${inspect?.State.Status ?? "unknown"})`,
      );
    }

    const exec = await container.exec({
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: ["/bin/sh", "-lc", "exec $(command -v bash || echo /bin/sh)"],
      Env: [`TERM=${term}`],
    });

    // We need the raw bidirectional socket (with Tty:true it carries PTY bytes
    // with no multiplexing header), which dockerode gets via `{hijack: true}`.
    // We do NOT use that: under Bun the hijacked start never settles — the daemon
    // sends `101 UPGRADED` and Bun's node:http doesn't surface the upgrade to
    // docker-modem, so the promise hangs forever and the service terminal
    // connected and then sat silent on every Bun-based api (the Docker image and
    // the compiled desktop binary). Measured: Node 22 round-trips, Bun 1.3.1
    // hangs. `startExecStream` performs the same upgrade on a plain socket, so it
    // behaves identically on both — see docker-exec-stream.ts.
    const duplex = await startExecStream(
      daemonConnectionFrom(this.docker),
      (exec as unknown as { id: string }).id,
      { tty: true, stdin: true },
    );

    // Set the initial window. Dockerode's resize() POSTs
    // /exec/{id}/resize?h={rows}&w={cols}. Safe to call before any
    // data flows.
    try {
      await exec.resize({ h: rows, w: cols });
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      // ignore — the shell will still work at its default size
    }

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    duplex.on("data", (chunk: Buffer) => stdout.write(chunk));
    // startExecStream hands back a PAUSED stream (it may hold the shell's first
    // prompt); flow it now that the sink is attached.
    duplex.resume();
    duplex.on("end", () => {
      stdout.end();
      stderr.end();
    });
    duplex.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/runtime/docker");
      stdout.end();
      stderr.end();
    });

    const stdin = new Writable({
      write(chunk, _enc, cb) {
        duplex.write(chunk, (err) => cb(err ?? undefined));
      },
      final(cb) {
        try {
          duplex.end();
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          // already ended
        }
        cb();
      },
    });

    const closeListeners: Array<(code: number | null, signal?: string) => void> = [];
    let closed = false;
    const fireClose = (code: number | null, signal?: string) => {
      if (closed) return;
      closed = true;
      for (const cb of closeListeners) {
        try {
          cb(code, signal);
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          /* listener bug shouldn't kill cleanup */
        }
      }
    };

    duplex.on("close", () => {
      // Best-effort exit-code lookup. exec.inspect() returns the code
      // for a finished exec; null/undefined means we couldn't reach
      // dockerd in time (network blip, container gone) — surface as -1.
      exec
        .inspect()
        .then((info) => fireClose(info.ExitCode ?? null))
        .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return fireClose(null); });
    });

    return {
      stdin,
      stdout,
      stderr,
      setWindow: (c, r) => {
        const sc = clampShellWindow(c, 80, 1, 1000);
        const sr = clampShellWindow(r, 24, 1, 500);
        // resize() returns a promise we deliberately ignore — the WS
        // bridge calls this on every resize event, swallowing the
        // promise prevents an unhandled rejection if the exec has
        // already exited.
        void exec.resize({ h: sr, w: sc }).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return undefined; });
      },
      close: (_signal?: string) => {
        try {
          duplex.end();
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          /* already ended */
        }
        try {
          duplex.destroy();
        } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
          /* already destroyed */
        }
      },
      onClose: (cb) => {
        closeListeners.push(cb);
      },
    };
  }

  /**
   * Non-interactive one-shot exec INSIDE a container. Sibling of
   * `openServiceShell` for the advisory port probe and app prepare steps — reads
   * stdout, stderr and the exit code. Runs in the CONTAINER, not on the daemon
   * host (never use `this.executor` here).
   */
  private async execInContainer(
    containerId: string,
    command: string,
    opts?: { timeout?: number },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const container = this.docker.getContainer(containerId);
    const inspect = await container.inspect().catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return null; });
    if (!inspect?.State.Running) {
      throw new Error(
        `Container ${containerId} is not running (status: ${inspect?.State.Status ?? "unknown"})`,
      );
    }

    const timeoutMs = opts?.timeout ?? DEFAULT_IN_CONTAINER_EXEC_TIMEOUT_MS;
    const watchdogCmd = buildInContainerExecCmd(command, timeoutMs);
    const watchdogMs = Number(watchdogCmd[watchdogCmd.length - 1]) * 1000;
    const startedAt = Date.now();

    const exec = await container.exec({
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: watchdogCmd,
    });

    // NO `hijack`, and it must stay that way — same trap DockerEdgeExecutor.run()
    // documents. Hijack makes docker-modem ask for a connection upgrade; the daemon
    // answers `101 Switching Protocols`, and under Bun node:http reports that as a
    // plain `response` instead of an `upgrade`, so modem turned every SUCCESSFUL
    // exec into `(HTTP code 101) unexpected - <the command's own stdout>`. The api
    // runs Bun (image + compiled desktop binary), so every app prepare step
    // (Convex `adminKey`) "failed" while actually succeeding, and a `mustSucceed`
    // step would have failed the whole deploy. Only interactive stdin needs the raw
    // socket — see `openServiceShell`, which hand-rolls the upgrade instead.
    const stream = await exec.start({ stdin: false });

    // Buffer raw bytes and frame-split at the end rather than piping through
    // modem.demuxStream: Tty:false output is multiplexed, frames straddle chunk
    // boundaries, and a whole-buffer parse also tolerates unframed output.
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      // Deliberately the SAME deadline the container-side watchdog enforces, so
      // having one doesn't lengthen the caller's timeout. Whichever fires first,
      // the remote process still gets killed — this side only stops waiting.
      const timer = setTimeout(() => {
        stream.destroy?.();
        reject(new Error(`exec timed out after ${timeoutMs}ms`));
      }, watchdogMs);
      const settle = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      stream.on("end", () => settle());
      stream.on("close", () => settle());
      stream.on("error", (err: Error) => { observeCaughtError(err, "adapters/runtime/docker"); return settle(err); });
    });

    let stdout = "";
    let stderr = "";
    for (const frame of splitDockerFrames(Buffer.concat(chunks))) {
      if (frame.stdout) stdout += frame.data.toString("utf8");
      else stderr += frame.data.toString("utf8");
    }

    // The output stream can end while the exec is still marked Running with a
    // null ExitCode; resolveExecExitCode polls that window out and fails rather
    // than reading it as a success (see its doc).
    const exitCode = await resolveExecExitCode(exec);

    // The in-container watchdog fired: report it as the timeout it is, not as a
    // bare 143 (whose "output" would be a half-finished command's).
    if (exitCode === SIGTERM_EXIT_CODE && Date.now() - startedAt >= watchdogMs) {
      throw new Error(`exec timed out after ${timeoutMs}ms`);
    }

    return { exitCode, stdout, stderr };
  }

  /** Command runner scoped to the inside of the container (advisory port probe,
   *  app prepare steps). Throws on a non-zero exit with the command's own output
   *  as the message. */
  async inContainerExecutor(containerId: string): Promise<PortProbeExecutor> {
    if (isDockerReplicaRef(containerId)) containerId = await this.replicas.primary(containerId);
    await this.assertContainerAccess(containerId);
    return {
      exec: async (command: string, opts?: { timeout?: number }) => {
        const { exitCode, stdout, stderr } = await this.execInContainer(containerId, command, opts);
        // `exitCode &&` would have let 0 AND null through — and null is exactly
        // the "couldn't read the exit code" case, so a failed command's stdout
        // came back as its captured value. execInContainer no longer returns
        // null; this stays strict so it can't come back.
        if (exitCode !== 0) {
          throw new Error(stdout.trim() || stderr.trim() || `exec exited with code ${exitCode}`);
        }
        return stdout;
      },
    };
  }

  // ── Compose / multi-service ────────────────────────────────────────────

  /**
   * Ensure a project-level Docker network exists.
   * All services in a compose project share this network and can
   * reach each other by service name as hostname.
   */
  async ensureNetwork(slug: string, signal?: AbortSignal): Promise<string> {
    const networkName = `openship-${slug}`;
    // list-then-create is check-then-act: two concurrent deploys for the same
    // slug would both miss and both create, yielding two networks with the same
    // name (Docker allows it) and ambiguous name lookups. Serialize per server.
    const critical = async () => {
      signal?.throwIfAborted();
      const networks = await this.docker.listNetworks({
        filters: { name: [networkName] },
        ...(signal ? { abortSignal: signal } : {}),
      });

      // listNetworks does substring matching, verify exact name
      const existing = networks.find((n) => n.Name === networkName);
      if (existing) return existing.Id;

      signal?.throwIfAborted();
      const network = await this.docker.createNetwork({
        Name: networkName,
        Driver: "bridge",
        Labels: this.networkLabels(slug),
        ...(signal ? { abortSignal: signal } : {}),
      });
      return network.id;
    };
    return this.provisionLock ? this.provisionLock.run(critical) : critical();
  }

  async ensureServiceGroup(config: {
    deploymentId: string;
    projectId: string;
    slug: string;
  }): Promise<MultiServiceGroupHandle> {
    void config.deploymentId;
    const networkId = await this.ensureNetwork(config.slug);
    // Self-heal network membership. A container joins the network only at
    // CREATE time (see deployServiceWorkload). Normal/partial/smart redeploys
    // are fine — the network is reused by name so its id is stable and
    // survivors stay attached. This covers the narrow case where the network's
    // identity changed out-of-band (docker network prune/rm, daemon/host
    // rebuild): survivors fall off it and become unreachable by name
    // (ESERVFAIL). Reconnecting every project container here, once per deploy,
    // makes membership independent of that.
    await this.reconcileNetworkMembership(networkId, config.projectId);
    return { id: networkId };
  }

  /**
   * Join already-running containers (migration attach-live reuse) to a project's
   * `openship-<slug>` network with a DNS alias each — so a natively-deployed
   * service in the SAME project resolves them by name (e.g. a freshly-built `web`
   * reaching the reused `postgres:5432`). These containers keep their ORIGINAL
   * openship labels, so the label-scoped reconcileNetworkMembership never joins
   * them; this is the explicit, additive join (a network connect does NOT restart
   * the container or touch its volumes). Idempotent + best-effort per member.
   */
  async joinServiceGroupContainers(
    slug: string,
    members: Array<{ containerId: string; aliases: string[] }>,
    options?: { strict?: boolean },
  ): Promise<void> {
    if (members.length === 0) return;
    const networkId = await this.ensureNetwork(slug);
    const network = this.docker.getNetwork(networkId);
    const expanded = [];
    for (const member of members) {
      if (!isDockerReplicaRef(member.containerId)) { expanded.push(member); continue; }
      const group = await this.replicas.members(member.containerId);
      expanded.push({ containerId: group.anchor.Id, aliases: member.aliases });
      for (const row of group.members) expanded.push({ containerId: row.Id, aliases: [replicaContainerName(row.Labels[REPLICA_GROUP_LABEL]!, Number(row.Labels[REPLICA_INDEX_LABEL]))] });
    }
    for (const m of expanded) {
      if (!m.containerId) continue;
      const aliases = m.aliases.filter(Boolean);
      try {
        await network.connect({
          Container: m.containerId,
          EndpointConfig: aliases.length ? { Aliases: aliases } : {},
        });
      } catch (err) {
        // Migration joins are advisory; shared service connections require success.
        const msg = (err as { message?: string })?.message ?? "";
        if (!/already exists|already connected/i.test(msg)) {
          if (options?.strict) throw err;
          errorDiagnostics.warn("adapters/runtime/docker",
            `[docker] group join failed for ${m.containerId.slice(0, 12)} (${aliases.join(", ")}): ${msg}`, err,
          );
        }
      }
    }
  }

  async leaveServiceGroupContainers(slug: string, containerIds: string[]): Promise<void> {
    const network = this.docker.getNetwork(`openship-${slug}`);
    let info: Awaited<ReturnType<typeof network.inspect>>;
    try { info = await network.inspect(); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return;
      throw error;
    }
    for (const containerId of new Set(await this.expandReplicaContainers(containerIds))) {
      if (!info.Containers?.[containerId]) continue;
      try { await network.disconnect({ Container: containerId, Force: true }); }
      catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      }
    }
    const remaining = await network.inspect();
    if (Object.keys(remaining.Containers ?? {}).length === 0) {
      // Another connection may arrive between inspect and remove. Docker refuses
      // to remove an occupied network; leave it for that connection.
      try { await network.remove(); }
      catch (error) {
        if (![404, 409].includes((error as { statusCode?: number }).statusCode ?? 0)) throw error;
      }
    }
  }

  /**
   * Guard for GRANDFATHERED (non-namespaced) services: a bare named volume that
   * another project's container already mounts is a cross-project collision —
   * the exact bug (two projects sharing one postgres volume) this change
   * prevents for new services. New namespaced services can't hit this (their
   * volume name is project-unique by construction).
   *
   * Only a FRESH claim is blocked: if THIS project already mounts the name
   * (it's the incumbent) a redeploy is never blocked — otherwise, during an
   * active collision, whichever owner redeployed first would be locked out of
   * its own release. Best-effort on the list call; throws ONLY on a real
   * newcomer collision so the operator renames it.
   */
  private async assertNoForeignNamedVolumeCollision(
    config: MultiServiceDeployConfig,
  ): Promise<void> {
    const named = new Set<string>();
    for (const spec of config.volumes) {
      const { source } = parseVolumeMount(spec);
      if (!source || isHostPathSource(source)) continue;
      named.add(source);
    }
    if (named.size === 0) return;

    let containers: Awaited<ReturnType<typeof this.docker.listContainers>>;
    try {
      containers = await this.docker.listContainers({ all: true });
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      return; // never block a deploy on a docker list hiccup
    }

    // Names THIS project already mounts → it's the incumbent, never blocked.
    // Only a name held solely by ANOTHER project is a collision.
    const ownNames = new Set<string>();
    const foreign = new Map<string, string>(); // volume name → other container name
    for (const c of containers) {
      const owner = c.Labels?.[OPENSHIP_LABEL.project];
      if (!owner) continue;
      for (const m of c.Mounts ?? []) {
        if (m.Type !== "volume" || !m.Name || !named.has(m.Name)) continue;
        if (owner === config.projectId) ownNames.add(m.Name);
        else if (!foreign.has(m.Name))
          foreign.set(m.Name, c.Names?.[0]?.replace(/^\//, "") ?? owner);
      }
    }
    for (const [name, other] of foreign) {
      if (ownNames.has(name)) continue; // incumbent — allow the owner's redeploy
      throw new Error(
        `Volume "${name}" is already used by another project's container "${other}". ` +
          `Rename this service's volume to a project-unique name before deploying, ` +
          `to avoid overwriting the other project's data.`,
      );
    }
  }

  /**
   * Ensure every container belonging to this project is attached to
   * `networkId` with its service-name alias. Idempotent (already-connected is a
   * no-op) and best-effort (never throws). Normal/partial/smart redeploys don't
   * strand containers (the network is reused by name → stable id); this heals
   * the narrow case where the network's identity changed out-of-band (docker
   * network prune/rm, daemon/host rebuild) and surviving containers fell off it.
   */

  /**
   * A container that can never be attached to a network, because it doesn't own a
   * network namespace to attach (compose `network_mode: container:…`/`none`, or a
   * migration-adopted `host`).
   *
   * Both membership loops below are best-effort and swallow errors, so without this
   * they'd still work — they'd just log "connect failed" for such a container on
   * every single deploy, forever, over something that is correct by design. Read
   * from `HostConfig.NetworkMode`, which `/containers/json` reports.
   */
  private cannotJoinNetworks(container: { HostConfig?: { NetworkMode?: string } }): boolean {
    const mode = container.HostConfig?.NetworkMode;
    return !!mode && (mode.startsWith("container:") || mode === "none" || mode === "host");
  }

  private async expandReplicaContainers(ids: string[]): Promise<string[]> {
    const result: string[] = [];
    for (const id of ids) {
      if (!isDockerReplicaRef(id)) { result.push(id); continue; }
      const { anchor, members } = await this.replicas.members(id, true);
      result.push(anchor.Id, ...members.map(member => member.Id));
    }
    return result;
  }

  private async reconcileNetworkMembership(networkId: string, projectId: string): Promise<void> {
    let containers: Awaited<ReturnType<typeof this.docker.listContainers>>;
    try {
      containers = await this.docker.listContainers({
        all: true,
        filters: { label: [`openship.project=${projectId}`] },
      });
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
      return;
    }
    const network = this.docker.getNetwork(networkId);
    for (const c of containers) {
      // Skip containers already on this exact network object.
      const onNetwork = Object.values(c.NetworkSettings?.Networks ?? {}).some(
        (n) => n?.NetworkID === networkId,
      );
      if (onNetwork) continue;
      if (this.cannotJoinNetworks(c)) continue;
      const service = c.Labels?.[REPLICA_INDEX_LABEL] && c.Labels[REPLICA_INDEX_LABEL] !== "0"
        ? replicaContainerName(c.Labels[REPLICA_GROUP_LABEL]!, Number(c.Labels[REPLICA_INDEX_LABEL]))
        : c.Labels?.[OPENSHIP_LABEL.service];
      try {
        await network.connect({
          Container: c.Id,
          EndpointConfig: service ? { Aliases: [service] } : {},
        });
      } catch (err) {
        // "already exists in network" races are fine; anything else is
        // swallowed — reconcile is best-effort and must not block deploy.
        const msg = (err as { message?: string })?.message ?? "";
        if (!/already exists|already connected/i.test(msg)) {
          // best-effort: leave a breadcrumb, don't throw
          errorDiagnostics.warn("adapters/runtime/docker",
            `[docker] reconcile connect failed for ${c.Id.slice(0, 12)} → ${networkId.slice(0, 12)}: ${msg}`, err,
          );
        }
      }
    }
  }

  /**
   * Attach every container of `projectId` to the given networks (by name) — for
   * cross-project service links: a consumer joins a linked database app's
   * network so private aliases resolve. Legacy joins are advisory; callers can
   * require success and prune previously linked networks for service sharing.
   */
  async attachToExternalNetworks(
    projectId: string,
    networkNames: string[],
    extraContainerIds: string[] = [],
    options?: { prunePrefix?: string; retain?: string[]; strict?: boolean; onlyContainerIds?: string[] },
  ): Promise<void> {
    if (networkNames.length === 0 && !options?.prunePrefix) return;
    let containers: Awaited<ReturnType<typeof this.docker.listContainers>>;
    try {
      containers = options?.onlyContainerIds ? [] : await this.docker.listContainers({
        all: true,
        filters: { label: [`openship.project=${projectId}`] },
      });
    } catch (error) {
      if (options?.strict) throw error;
      return;
    }
    /**
     * The label filter alone is structurally blind to ADOPTED containers.
     *
     * A migration that reuses containers in place cannot relabel them — labels are
     * immutable — so an adopted container keeps its ORIGINAL `openship.*`/compose labels
     * and `openship.project=<id>` never matches it. Connect an app to a migrated project in
     * INTERNAL mode and the alias (`db:5432`) was written into the consumer's env while the
     * adopted container was never joined to the network: the connection simply failed to
     * resolve at runtime, and the UI reported success.
     *
     * So the caller may name containers explicitly — the same identity chain the READ paths
     * use (stored container id, not label) — and they are unioned in, de-duped by id.
     */
    const includedContainerIds = await this.expandReplicaContainers(options?.onlyContainerIds ?? extraContainerIds);
    if (includedContainerIds.length > 0) {
      const seen = new Set(containers.map((c) => c.Id));
      for (const id of includedContainerIds) {
        if (seen.has(id)) continue;
        try {
          const info = await this.docker.getContainer(id).inspect();
          containers.push({
            Id: info.Id,
            NetworkSettings: { Networks: info.NetworkSettings?.Networks ?? {} },
            HostConfig: { NetworkMode: info.HostConfig?.NetworkMode },
          } as unknown as (typeof containers)[number]);
          seen.add(info.Id);
        } catch (error) {
          // A recorded container may already have been replaced by this deploy.
          if (options?.onlyContainerIds || (options?.strict && !isDockerNotFoundError(error))) throw error;
        }
      }
    }
    if (options?.prunePrefix) {
      const retain = new Set([...networkNames, ...(options.retain ?? [])]);
      for (const container of containers) {
        for (const name of Object.keys(container.NetworkSettings?.Networks ?? {})) {
          if (name.startsWith(options.prunePrefix) && !retain.has(name)) {
            await this.leaveServiceGroupContainers(name.slice("openship-".length), [container.Id]);
          }
        }
      }
    }
    for (const name of networkNames) {
      const network = this.docker.getNetwork(name);
      let netId: string;
      try {
        const info = await network.inspect();
        netId = info.Id;
      } catch (error) {
        if (options?.strict) throw error;
        continue; // network absent (source app not deployed) — skip
      }
      for (const c of containers) {
        const onNetwork = Object.values(c.NetworkSettings?.Networks ?? {}).some(
          (n) => n?.NetworkID === netId,
        );
        if (onNetwork) continue;
        if (this.cannotJoinNetworks(c)) {
          if (options?.strict) throw new Error("Private service connections require containers with bridge networking.");
          continue;
        }
        try {
          await network.connect({ Container: c.Id });
        } catch (err) {
          const msg = (err as { message?: string })?.message ?? "";
          if (!/already exists|already connected/i.test(msg)) {
            if (options?.strict) throw err;
            errorDiagnostics.warn("adapters/runtime/docker", `[docker] link-connect failed for ${c.Id.slice(0, 12)} → ${name}: ${msg}`, err);
          }
        }
      }
    }
  }

  /** Remove a project network. Already-gone is idempotent success. */
  async removeNetwork(slug: string): Promise<void> {
    const networkName = `openship-${slug}`;
    try {
      const network = this.docker.getNetwork(networkName);
      await network.remove();
    } catch (err) {
      if (!isDockerNotFoundError(err)) throw err;
    }
  }

  /**
   * Deploy a single service container on a project network.
   * Unlike `deploy()` which binds to a random host port,
   * service containers join the project network with their service name as hostname.
   * External port bindings are only created for services that explicitly expose ports.
   */
  async deployServiceWorkload(
    group: MultiServiceGroupHandle,
    config: MultiServiceDeployConfig,
    onLog?: LogCallback,
  ): Promise<MultiServiceDeployResult> {
    const log = onLog ?? (() => {});
    await this.replicas.prepare(config);
    if ((config.replicas ?? 1) > 1) {
      return this.replicas.deployService(group, config, onLog);
    }
    const staged = this.stagedServices.has(config);
    const containerName = config.replica ? replicaContainerName(config.replica.group, config.replica.index) : staged ? newcomerName(config) : `openship-${config.slug}-${config.serviceName}`;

    // Validate the swap setting against the daemon BEFORE pulling the image or
    // removing the currently-serving container.
    await this.assertSwapSupported(config.resources);

    // Resolve and validate the complete create payload before any irreversible
    // action. A malformed later port/volume/health setting must not be discovered
    // only after the currently-serving container has already been removed.
    const serviceEnv = splitRuntimeEnv(config.environment);
    if (serviceEnv.dropped.length > 0) {
      log({
        timestamp: new Date().toISOString(),
        level: "warn",
        message: `[${config.serviceName}] ${droppedRuntimeEnvMessage(serviceEnv.dropped)}`,
      });
    }
    const env = [
      ...(config.publicPort && config.environment.PORT === undefined
        ? [`PORT=${config.publicPort}`]
        : []),
      ...serviceEnv.entries.map(([k, v]) => `${k}=${v}`),
    ];
    let cmd = resolveComposeCmd(config);
    const entrypoint = resolveComposeEntrypoint(config.advanced);
    const hostMappings = parseContainerHosts(config.advanced?.extraHosts);
    const extraHosts = hostMappings &&
      Object.entries(hostMappings).map(([host, address]) => `${host}:${address}`);
    const sharedNetwork = config.namespaces?.network;
    const sharesNetns = !!sharedNetwork && sharedNetwork !== "none";
    if (sharesNetns && extraHosts?.length) {
      throw new Error("extra_hosts cannot be used with a shared container network namespace");
    }
    const ownsProjectEndpoint = ownsNetworkEndpoint(sharedNetwork);
    const sharedPid = config.namespaces?.pid;
    const { exposedPorts, portBindings } = parsePortBindings(config.ports);
    if (!config.namespaceVolumes) {
      await this.assertNoForeignNamedVolumeCollision(config);
    }
    const restartPolicy = resolveRestartPolicy(config.restart);
    const healthcheck = toDockerHealthcheck(config.advanced?.healthcheck);
    const stopConfig = toStopConfig(config.advanced);
    validateComposeGpuConfig(config.advanced);
    const shmSize = parseComposeShmSize(config.advanced?.shmSize);
    const deviceRequests = toDeviceRequests(config.advanced?.gpus);

    // Acquire an external image BEFORE touching the running container. This is
    // especially important for incoming-webhook redeploys of mutable tags: a
    // registry/auth/network failure must leave the currently-serving workload
    // intact instead of removing it and then discovering that no replacement
    // can be prepared.
    if (!config.imageAlreadyPrepared) {
      try {
        log({
          timestamp: new Date().toISOString(),
          message: `Pulling image ${config.image}...\n`,
          level: "info",
        });
        // Shared pull path — blocking `docker pull` over SSH so a first-time
        // pull on a fresh remote server can't hang (followProgress-over-SSH).
        await this.pullImage(config.image, { force: config.forcePull });
      } catch (err) {
        log({
          timestamp: new Date().toISOString(),
          message: `Failed to pull ${config.image}: ${err}\n`,
          level: "error",
        });
        throw err;
      }
    } else if (/(?:^|@)sha256:[a-f0-9]{64}$/.test(config.image)) {
      // A prepared ref may have been pruned after cohort preflight. Validate
      // availability again before stopping the old container, without pulling
      // a mutable substitute or contacting the registry during cutover.
      await this.inspectDeploymentImage(config.image);
    }

    const scopedBinds = this.preparedVolumes.get(config) ?? await this.serviceVolumeBinds(config);
    const binds = scopedBinds.length > 0 ? scopedBinds : undefined;

    // Labels belong to the replacement image. Resolve them after acquisition,
    // before stopping the live service, including on a fresh deployment host.
    if (!config.advanced?.entrypoint && cmd?.length === 3 && cmd[0] === "sh" && cmd[1] === "-c") {
      const start = imageStartCommand((await this.inspectDeploymentImage(config.image)).Config?.Labels, cmd[2]);
      if (start) cmd = ["sh", "-c", start];
    }

    // Flush the existing service before removing it, using Docker's normal
    // shutdown semantics even without an explicit Compose grace period.
    if (!staged && !config.replica) {
      await removeDockerContainer(this.docker, containerName, {
        assertAccess: (id) => this.assertContainerAccess(id),
      });
    }

    // Environment variables. Inject PORT=<service port> (like the single-app
    // deploy path) so an app that binds `process.env.PORT` listens on the port
    // the route proxies to — otherwise a monorepo/compose backend (e.g. Express
    // `PORT || 5000`) binds a default that doesn't match its route → 502. Never
    // override a PORT the service already sets.
    // Filtered on this site too, and not only for our own generated images: this
    // path serves monorepo sub-app rows as well as compose rows, and a sub-app
    // image IS one of ours with node_modules/.bin baked into ENV PATH. The cost is
    // that a compose author who wrote `environment: PATH:` by hand no longer gets
    // `docker compose up` semantics — hence the warning rather than silence.
    log({
      timestamp: new Date().toISOString(),
      message: `Creating service container ${containerName} from ${config.image}...\n`,
      level: "info",
    });
    // Per-service caps, stated explicitly — see the single-app path for why.
    log({
      timestamp: new Date().toISOString(),
      message: `Resource limits: ${describeResourceLimits(config.resources)}\n`,
      level: "info",
    });
    // Say what sharing costs, in the build log, at the moment it's applied. A
    // silently-inert port list is how the operator ends up debugging a 502 against
    // a service that was never listening where they published it.
    if (sharedNetwork) {
      log({
        timestamp: new Date().toISOString(),
        message:
          `Network namespace: ${sharedNetwork} — this container gets no interface of its own` +
          (sharesNetns
            ? `, so its ports, project-network alias, and hostname come from the service it shares` +
              `. Publish and route on THAT service instead.\n`
            : ` and no network access at all.\n`),
        level: "warn",
      });
    }
    if (sharedPid) {
      log({
        timestamp: new Date().toISOString(),
        message: `PID namespace: ${sharedPid}\n`,
        level: "info",
      });
    }

    const container = await this.docker.createContainer({
      name: containerName,
      Image: config.image,
      Cmd: cmd,
      // Entrypoint (#575). SPREAD rather than assigned, because `undefined` and `[]`
      // must reach Docker differently: absent leaves the image's own ENTRYPOINT
      // alone, while `Entrypoint: []` clears it. Assigning `undefined` would send the
      // key, and the same conditional-spread shape is why `toStopConfig` returns an
      // object instead of nullable fields.
      ...(entrypoint === undefined ? {} : { Entrypoint: entrypoint }),
      Env: env,
      // Docker rejects an explicit hostname when the network namespace is another
      // container's — that container owns the UTS identity too.
      ...(sharesNetns ? {} : { Hostname: staged || config.replica ? containerName : config.serviceName }),
      Labels: {
        ...this.labels({
          deploymentId: config.deploymentId,
          projectId: config.projectId,
        }),
        [OPENSHIP_LABEL.service]: config.serviceName,
        ...(config.replica ? replicaLabels(config.replica) : {}),
      },
      ...(healthcheck && { Healthcheck: healthcheck }),
      ...stopConfig,
      ...(ownsProjectEndpoint ? { ExposedPorts: exposedPorts } : {}),
      HostConfig: {
        RestartPolicy: restartPolicy,
        LogConfig: DEFAULT_CONTAINER_LOG_CONFIG,
        ...dockerResourceLimits(config.resources),
        // GPU (compose `deploy.resources.reservations.devices` / `gpus` / `runtime: nvidia`).
        // Conditional spread: no GPU asked = no key sent, so a host without the nvidia
        // toolkit is never handed a request it would reject.
        ...(deviceRequests ? { DeviceRequests: deviceRequests } : {}),
        ...(config.advanced?.runtime ? { Runtime: config.advanced.runtime } : {}),
        ...(shmSize !== undefined ? { ShmSize: shmSize } : {}),
        ...(ownsProjectEndpoint && !config.replica ? { PortBindings: portBindings } : {}),
        Binds: binds,
        // The project network is the default; a compose `network_mode` replaces it.
        NetworkMode: sharedNetwork ?? group.id,
        ...(extraHosts?.length ? { ExtraHosts: extraHosts } : {}),
        ...(sharedPid ? { PidMode: sharedPid } : {}),
      },
      // A declared network mode means there is no endpoint to name — omit the
      // block entirely rather than send an empty one (and never contradict
      // `NetworkMode: none` by attaching a network anyway).
      ...(ownsProjectEndpoint
        ? {
            NetworkingConfig: {
              EndpointsConfig: {
                [group.id]: {
                  // Default service name plus any operator-chosen aliases; both
                  // resolve to this container on the project network.
                  Aliases: config.replica ? [containerName] : staged ? [] : buildNetworkAliases(config.serviceName, config.extraAliases),
                },
              },
            },
          }
        : {}),
    });

    try {
      await container.start();
    } catch (startErr) {
      // Clean up the created container so it doesn't become orphaned
      try {
        await container.remove({ force: true });
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/runtime/docker");
        /* best effort */
      }
      throw startErr;
    }

    // Get container IP on the project network
    const data = await container.inspect();
    const { ip, hostPort, hostPortByContainerPort } = extractNetworkInfo(data);

    // Record the content-addressable digest actually running so the update
    // scanner can later detect a moved mutable tag. Best-effort: a locally-built
    // image has no RepoDigests, and any inspect failure must not fail the deploy.
    const imageDigest = await this.resolveImageDigest(config.image).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "adapters/runtime/docker"); return undefined; });

    log({
      timestamp: new Date().toISOString(),
      message: `Service ${config.serviceName} started (${container.id.slice(0, 12)})${ip ? ` at ${ip}` : ""}.\n`,
      level: "info",
    });

    return {
      containerId: container.id,
      status: "running",
      ip,
      hostPort,
      ...(hostPortByContainerPort ? { hostPortByContainerPort } : {}),
      imageDigest,
    };
  }

  /**
   * Resolve the `repo@sha256:…` digest of a pulled image from its RepoDigests,
   * preferring the entry whose repo matches `ref` (an image may carry digests
   * for several repos). Returns undefined for a locally-built image (no
   * RepoDigests) or any inspect error. Works local + SSH (plain inspect, no
   * followProgress). Never throws.
   */
  /**
   * PUBLIC because it is the only anchor the update scanner has.
   *
   * `resolveDeployedDrift` reads `service_deployment.image_digest` to tell a moved mutable
   * tag (`:latest`, `:16`) from an unchanged one — a REF comparison can't, since the ref
   * string is identical either way. A deploy records it here; an ADOPTED stack records
   * nothing, and an adopted stack is image-mode by definition (registry images, no repo),
   * so every migrated `postgres:16`/`redis:7` project was told "up to date" forever. The
   * adopt paths need to read it for a container they did not create.
   */
  async resolveImageDigest(ref: string, repositoryRef = ref): Promise<string | undefined> {
    const info = await this.inspectDeploymentImage(ref);
    return matchingRegistryDigest(repositoryRef, info.RepoDigests);
  }

  async deployService(
    config: MultiServiceDeployConfig & { networkId: string },
    onLog?: LogCallback,
  ): Promise<MultiServiceDeployResult> {
    return this.deployServiceWorkload({ id: config.networkId }, config, onLog);
  }
}
