/**
 * Backup adapter contracts — four independent axes, composed by the
 * BackupOrchestrator. Each axis is a registry-discovered plug-in:
 *
 *   Trigger     WHEN  — manual / cron / webhook / pre-deploy
 *   Executor    HOW   — docker / cloud / ssh
 *   Producer    WHAT  — volume / pg_dump / mysql_dump / redis_rdb / mongo_dump / custom
 *   Destination WHERE — s3-compatible / sftp / local / http-upload / future
 *
 * The orchestrator never imports concrete adapters — it resolves them
 * from the registry by name. Adding a new database type, runtime, or
 * storage backend is a single-file addition.
 */

import type { Readable } from "node:stream";

// ─── Common ──────────────────────────────────────────────────────────────────

/** A reference to one of the user's deployed services. Adapters get
 *  this opaque shape from the orchestrator — they don't reach back
 *  into the DB. Everything an executor or producer might need about
 *  the service is on this handle. */
export interface ServiceHandle {
  /** Optional external PostgreSQL source reached from this execution container.
   * Credentials stay in memory; dumps never record this connection in metadata. */
  postgresConnection?: {
    host: string;
    hostAddress: string;
    port: number;
    user: string;
    password: string;
    database: string;
    sslMode: "require" | "verify-ca" | "verify-full";
    channelBinding?: "disable" | "prefer" | "require";
  };
  /** Stable source id: a service, standalone project, or mail server. */
  id: string;
  projectId: string;
  /** Compose-style service name; used for hostnames + container names. */
  name: string;
  /** Image tag, e.g. "postgres:16" or "node:22". Producers regex this
   *  for autodetection. */
  image: string | null;
  /** Plaintext env at backup time — needed by producers that invoke
   *  `pg_dump -U $POSTGRES_USER` etc. The orchestrator decrypts the
   *  per-service env_vars before constructing the handle. */
  env: Record<string, string>;
  /** Declared persistent volumes in Compose syntax. The
   *  executor parses these to discover sources. */
  volumes: string[];
  /** Runtime-specific container/workspace id when the service is
   *  currently deployed. Null if it has never deployed or was destroyed. */
  containerId: string | null;
  /**
   * Whether that container is actually RUNNING, when we were able to ask.
   *
   * `undefined`/`null` mean UNKNOWN — a runtime that cannot enumerate containers
   * (cloud), an unreachable host, or a caller that never looked. Unknown is not
   * "no": a producer must treat it as permission to proceed, or every cloud and
   * bare source would lose its logical dump.
   *
   * Only `false` is evidence. It exists because `containerId` cannot carry this:
   * a STOPPED container still has an id, so a dump producer that keys on presence
   * alone selects itself and then fails at the exec (`is not running`) instead of
   * falling back to the volume snapshot — which for a stopped database is the
   * COLD, and therefore better, artifact.
   */
  containerRunning?: boolean | null;
  /** Project slug — used in destination key paths. */
  projectSlug: string;
  /** Whether this service's NAMED volumes are project-scoped
   *  (openship-<slug>-<name>). Mirrors service.namespaceVolumes so the DB
   *  fallback in listSources resolves the same name deploy used. False for
   *  grandfathered pre-migration services (bare names). */
  namespaceVolumes: boolean;
  /** Migration includes bind-mounted config files; default backups keep their
   * existing directory/volume selection. */
  includeFileBinds?: boolean;
}

export interface ExecExitInfo {
  code: number;
  signal?: NodeJS.Signals;
  /** Captured stderr (truncated to 16 KiB). */
  stderr: string;
}

// ─── Executor (HOW) ──────────────────────────────────────────────────────────

/** The set of physical sources an executor can pull bytes out of for a
 *  given service. Producers iterate this to decide what to back up. */
export interface BackupSource {
  /** False for a single bind-mounted file when explicitly requested. */
  isDirectory?: boolean;
  /** Opaque id understood by the executor — typically the path or
   *  volume name. */
  id: string;
  /** Mount point inside the service (`/var/lib/postgresql/data`). */
  target: string;
  /** Where the bytes physically live on the host runtime. For Docker
   *  named volumes this is just the volume name; for bind mounts the
   *  host path; for cloud workspaces a synthetic id. */
  source: string;
  type: "volume" | "bind" | "tmpfs" | "workspace-disk";
  /** Best-effort size in bytes. Not all executors can probe cheaply
   *  (we don't `du -sb` by default). Undefined when unknown. */
  sizeHint?: number;
}

export interface ExecuteCommandOpts {
  env?: Record<string, string>;
  user?: string;
  /** Working directory inside the service. */
  cwd?: string;
  /**
   * Give up after this long with NO stdout/stderr — not this long overall.
   * Same reasoning as `StreamPathOpts.idleTimeoutMs`: a large `pg_dump` that is
   * actively streaming must not be cut off by elapsed time alone, but a wedged
   * exec that never prints a byte should fail within minutes, not hours.
   * Executors own their defaults; `undefined` means "the executor's", never
   * "unbounded".
   */
  idleTimeoutMs?: number;
  /** Absolute ceiling regardless of traffic, behind `idleTimeoutMs`. Docker
   *  exec default 6 hours, matching capture/restore helpers. */
  timeoutMs?: number;
  /** Cancel a command/restore owned by this operation. */
  signal?: AbortSignal;
}

export interface StreamPathOpts {
  /** Online snapshots relative to the selected named volume. */
  sqlitePaths?: string[];
  /** Physical store selected before the executor refreshes its mount list. */
  expectedSource?: Pick<BackupSource, "source" | "type">;
  compression?: PayloadCompression;
  /** Glob-ish patterns to exclude (passed to tar `--exclude`). */
  exclude?: string[];
  /**
   * Give up after this long with NO output — not this long overall. Same
   * reasoning as `ReceiveStreamOpts.idleTimeoutMs`, and deliberately the same
   * default (10 min on the docker helper): a volume big enough to need hours to
   * restore needs hours to capture, and the direction that fails silently is
   * this one. Executors own their defaults; `undefined` means "the executor's",
   * never "unbounded".
   */
  idleTimeoutMs?: number;
  /** Absolute ceiling regardless of traffic, behind `idleTimeoutMs`. Docker
   *  helper default 6 hours, matching restore. */
  timeoutMs?: number;
  /**
   * Freeze the service's own processes while the copy runs, so the archive is a
   * point-in-time image rather than a torn one.
   *
   * A `tar` of a live volume is CRASH-CONSISTENT: the app keeps writing while the copy
   * walks the tree, so files captured early and late disagree, and a database data
   * directory copied that way can be unrecoverable. Quiescing uses Docker's native cgroup
   * freezer (`docker pause`) on the TARGET container — the tar helper is a separate
   * container on the same volume and is not frozen, so the copy proceeds against a
   * filesystem where this container is no longer writing. Other writers must pause separately.
   *
   * What it buys and what it does NOT:
   *  - removes concurrent writes for the duration of the copy;
   *  - does NOT flush the application's own in-memory buffers or force an fsync, so a
   *    database still deserves its logical dump (pg_dump/mysqldump) over this.
   *
   * Opt-in, never implied: the service is unavailable for as long as the copy takes, which
   * for a large volume is minutes. The caller chooses availability or consistency; the
   * artifact records which it got.
   */
  quiesce?: boolean;
}

export interface ReceiveStreamOpts {
  /** Recheck capture identity against the mounts visible at write time. */
  recordedVolume?: Record<string, unknown>;
  compression?: PayloadCompression;
  /** Incoming archive contains one file at the canonical `file` entry. */
  sourceIsFile?: boolean;
  /** Wipe the target before extracting. Default false — adapter-
   *  specific safer modes (delete-then-recreate volume) take precedence. */
  clearTarget?: boolean;
  /**
   * Give up after this long with NO traffic in either direction — not this long
   * overall. Default 10 minutes; 0/undefined at the executor means "use the
   * default", never "unbounded".
   *
   * Idle rather than wall-clock because the two states are indistinguishable by
   * elapsed time alone: a 50GB extract legitimately runs for hours, and #434's
   * hang also lasts hours. They differ in traffic — `tar -x` consumes stdin
   * continuously, a wedged helper moves nothing — so the idle timer separates
   * them exactly where a wall-clock bound has to choose between strangling the
   * first and missing the second.
   * Docker stages uploads first: this idle guard ends at upload EOF, while
   * local validation and extraction remain covered by timeoutMs and signal.
   */
  idleTimeoutMs?: number;
  /** Absolute ceiling regardless of traffic, as a last resort behind
   *  `idleTimeoutMs`. Default 6 hours. */
  timeoutMs?: number;
  /**
   * Abort an in-flight extract. Aborting mid-extract leaves the target holding
   * partial data — the caller owns saying so; the executor only stops early and
   * reaps the helper.
   */
  signal?: AbortSignal;
  /**
   * Runs after the archive is fully staged and before the destination is mounted
   * or modified. Only a receiver that can keep the target untouched until this
   * resolves may call it. A rejection leaves the destination unchanged.
   * Receivers that write while reading do not call it.
   */
  beforeReplace?: () => Promise<void>;
}

/** Executor — the runtime-shaped axis. Speaks "run this command inside
 *  the service and give me its stdout as a stream". Producers compose
 *  with this; they don't know whether they're talking to Docker, the
 *  Oblien cloud, or an SSH host. */
export interface BackupExecutor {
  /** Identifies which RuntimeAdapter this executor pairs with. */
  readonly runtimeName: "docker" | "bare";
  /** False when stopping the service also stops access to its filesystem. */
  readonly supportsOfflineVolumeRestore?: boolean;
  /**
   * True when receiveStream stages the archive and awaits beforeReplace before
   * it mounts or changes the destination. Unset when the receiver writes as it
   * reads, so those restores keep streaming verification.
   */
  readonly defersDestinationWrite?: boolean;

  /** Discover what's backupable inside a service. */
  listSources(service: ServiceHandle): Promise<BackupSource[]>;

  /** Pause the service for the entire volume selection. Only a successful
   *  acquisition returns a release function, owned by the producer. */
  pauseForBackup?(service: ServiceHandle): Promise<() => Promise<void>>;

  /** Run a shell command inside the service. The stdout stream is
   *  returned immediately; `awaitExit` resolves with the exit code +
   *  stderr after the process completes. Producers use this for hot
   *  dumps (`pg_dump`, `mongodump`, `redis-cli BGSAVE`). */
  execStream(
    service: ServiceHandle,
    cmd: string[],
    opts?: ExecuteCommandOpts,
  ): Promise<{ stdout: Readable; awaitExit: Promise<ExecExitInfo> }>;

  /** Tar (and optionally compress) a source out of the service. The
   *  default cold-volume payload uses this. */
  streamPath(
    service: ServiceHandle,
    sourceId: string,
    opts?: StreamPathOpts,
  ): Promise<{ stdout: Readable; awaitExit: Promise<ExecExitInfo> }>;

  /** Push a stream INTO a service source. Used by producer.restore to
   *  load bytes back. */
  receiveStream(
    service: ServiceHandle,
    targetSourceId: string,
    body: Readable,
    opts?: ReceiveStreamOpts,
  ): Promise<{ bytesWritten: number }>;

  /** Same-daemon source→target copy in a single helper (no stream/SSH hop).
   *  Optional — only the docker executor implements it; the transfer core
   *  falls back to streamPath→receiveStream when it's absent. */
  copyVolumeLocal?(
    srcService: ServiceHandle,
    srcSourceId: string,
    dstService: ServiceHandle,
    dstSourceId: string,
    opts?: { clearTarget?: boolean },
  ): Promise<{ bytesWritten: number }>;

  /**
   * The environment the service's process is ACTUALLY running with.
   *
   * Producers detect a database and authenticate to it from `ServiceHandle.env`,
   * which is assembled from the service row plus the project's env-var rows. That
   * covers everything Openship deployed and nothing it adopted: a service row built
   * from a running container carries no `environment` at all, so `POSTGRES_DB` and
   * `POSTGRES_USER` are simply absent and `PgDumpProducer.detects()` returns false
   * for an image that is plainly postgres — the volume fallback then runs instead
   * and finds nothing to snapshot (#611). The credentials are right there in the
   * container's own `Config.Env`; nothing was reading them.
   *
   * Optional, and docker-only by nature — a bare host has no container to inspect,
   * and a cloud workspace's env is not ours to enumerate. Absent means "no extra
   * source of env", never an error.
   */
  readContainerEnv?(service: ServiceHandle): Promise<Record<string, string>>;

  /** Whether a named-volume source already exists on this daemon, and if so
   *  whether it holds data. Lets a caller REFUSE to overwrite a pre-existing,
   *  non-empty target volume (e.g. a cross-server migration that reuses bare
   *  volume names could otherwise clobber an unrelated volume on the target).
   *  Optional — docker-only; bind mounts / unknown → {exists:false,empty:true}. */
  probeVolume?(
    service: ServiceHandle,
    sourceId: string,
  ): Promise<{ exists: boolean; empty: boolean }>;

  /** Run a command inside the service with `body` piped to its stdin.
   *  Returns when the command exits. Used by DB-aware producers to
   *  stream dump bytes into `pg_restore` / `mysql` / `redis-cli` etc.
   *  without staging the whole file first. */
  pipeIntoCommand(
    service: ServiceHandle,
    cmd: string[],
    body: Readable,
    opts?: ExecuteCommandOpts,
  ): Promise<ExecExitInfo>;

  /** Stop a service so its volumes can be safely restored. */
  stopService(service: ServiceHandle): Promise<void>;

  /** Start a service after restore. */
  startService(service: ServiceHandle): Promise<void>;

  /** Is the service's runtime instance currently running? Used by the
   *  orchestrator to skip unnecessary stop calls. */
  isRunning(service: ServiceHandle): Promise<boolean>;
}

/** Factory takes the runtime adapter the executor pairs with. Each
 *  concrete factory asserts the runtime type (e.g. `instanceof
 *  DockerRuntime`) before downcasting. */
export type ExecutorFactory = (runtime: unknown) => BackupExecutor;

// ─── Producer (WHAT) ─────────────────────────────────────────────────────────

/**
 * Canonical payload kinds. Stored in `backup_policy.payload_kind` as a string — the
 * producer registry resolves by this name, so new kinds don't need a schema migration.
 *
 * RE-EXPORTED, not declared. The union used to be written out here as well as in
 * `@repo/core`, where the dashboard reads it — the two were a documented "mirror",
 * which is another way of saying the compiler was not checking them against each
 * other. The catalog in core is the declaration; every fact about a kind (its label,
 * its restore semantics, its config keys) is stated there once, and a kind that
 * exists here without a spec there is a compile error.
 */
// `export … from` re-exports without binding the name locally, and four
// declarations below annotate with it.
import type { PayloadCompression, PayloadKind } from "@repo/core";
export type { PayloadCompression, PayloadKind };

/**
 * The policy's `payloadConfig`, forwarded WHOLE by the orchestrator.
 *
 * D5: the orchestrator used to assemble this by hand-picking three keys, which
 * dropped every custom_command key — so each mail-server backup captured an
 * artifact with `restoreCommand: null` and could never be restored. The producer
 * read those keys off `opts` through a cast, which is why the typechecker never
 * saw the mismatch. A new payload key belongs HERE; the orchestrator forwards
 * the config unfiltered so the two halves cannot drift again.
 */
export interface ProducerOpts {
  /** Store complete snapshots with reusable blocks; interpreted by the storage pipeline. */
  incremental?: boolean;
  /** Which sources from `listSources()` to back up. Null = producer's
   *  default (usually "everything"). */
  sourceIds?: string[];
  sqlitePaths?: string[];
  /** For custom_command: the command to run. Legacy alias for
   *  `produceCommand`, still honored. */
  command?: string;
  /** Extra patterns to exclude (forwarded to executor). */
  exclude?: string[];
  /** custom_command: shell command whose stdout IS the artifact. */
  produceCommand?: string;
  /** custom_command: shell command whose stdin receives the artifact on
   *  restore. Frozen into the artifact's metadata at capture time — an artifact
   *  captured without it is permanently unrestorable. */
  restoreCommand?: string;
  /** custom_command: filename portion of the destination key. */
  artifactName?: string;
  /** Freeze the service once across every selected volume.
   *  Forwarded straight through from the policy's `payloadConfig`. */
  quiesce?: boolean;
  /**
   * `path`: absolute directories inside the service to archive, one artifact each.
   *
   * Validated with `validateBackupPath` at save time AND again in the producer — these
   * strings are interpolated into a shell command, and a policy row can predate the
   * validation or arrive from an import.
   */
  paths?: string[];
  /**
   * `path`: empty the target directory before extracting into it, instead of merging.
   *
   * Defaults FALSE, unlike a volume restore's `clearTarget`. A volume is a
   * single-purpose store, so replacing it wholesale is what an operator means; a
   * folder can be shared with other things the service put there. Refused outright for
   * a top-level or system directory — see `validateClearPath`.
   */
  clearPath?: boolean;
  /**
   * Compressor for a volume archive. Default `zstd` — the best ratio, and what every
   * existing artifact used.
   *
   * Worth exposing because zstd is NOT in `alpine:3`: the helper `apk add`s it at runtime,
   * which means a volume backup REQUIRES network egress from the helper (the executor's
   * `NetworkDisabled: compression !== "zstd"` is that dependency written down) and pays the
   * fetch on every capture and every restore. `gzip` is a busybox built-in, so it is
   * offline-capable and immediate at a worse ratio — the right choice on an air-gapped box,
   * and the reason the payload-matrix E2E finishes in seconds rather than minutes.
   *
   * Recorded on the artifact, and restore decompresses from that record, so changing it is
   * safe for artifacts already captured.
   */
  compression?: PayloadCompression;
}

/**
 * Deliberately does NOT carry a post-restore startup timeout. `startupTimeoutMs`
 * lived here for a while, dropped on the floor by every producer and read by no
 * executor — honoring it means building a readiness probe, which is a feature and
 * belongs with `OpenshipReadiness`, not a field that quietly implies one exists.
 */
export interface RestoreOpts {
  /** Staged producers call this after consuming the archive, before publishing it. */
  beforeReplace?: () => Promise<void>;
  /** Pass clearTarget through. */
  clearTarget?: boolean;
  /** Abort in-flight restore work. The payload's failure semantics determine
   *  whether an interrupted write rolls back or leaves partial data. */
  signal?: AbortSignal;
}

/** A single backup artifact — one file in the destination. A producer
 *  may yield multiple (e.g. multi-volume tar fan-out). */
export interface Artifact {
  /** Filename within the run's directory. e.g. "volume-pgdata.tar.zst". */
  name: string;
  /** The bytes themselves. The orchestrator pipes this into the
   *  destination + a sha256 hasher in parallel. */
  stream: Readable;
  /** Approximate size for progress reporting. Producer-provided when
   *  cheap to compute; undefined otherwise. */
  sizeHint?: number;
  payloadKind: PayloadKind;
  /** Free-form per-artifact metadata recorded in manifest.json. */
  metadata: Record<string, unknown>;
}

/** Resolved during restore: the artifact's persisted location + stream. */
export interface ArtifactRef {
  /** Destination key (full path within the bucket/store). */
  key: string;
  /** Producer-readable metadata captured at backup time. */
  metadata: Record<string, unknown>;
  payloadKind: PayloadKind;
  sha256: string;
  sizeBytes: number;
  /** Lazily-resolved stream from the destination. Finish validation
   *  before opening. Streaming restores mark the target at risk here.
   *  Staged restores defer that mark until beforeReplace. */
  open: () => Promise<Readable>;
}

/** Producer — the payload-shape axis. Auto-detected from
 *  `service.image` or selected explicitly in the policy. */
export interface BackupProducer {
  readonly kind: PayloadKind;
  /** The producer writes to a temporary file until beforeReplace authorizes publication. */
  readonly stagesRestore?: boolean;

  /** Read-only native readiness gate for database exports and restore targets. */
  waitUntilReady?(
    service: ServiceHandle,
    executor: BackupExecutor,
    signal?: AbortSignal,
  ): Promise<void>;

  /** True if this producer is the appropriate default for this
   *  service. Implementations regex `service.image`. Multiple
   *  producers may return true; the registry picks the first match
   *  (registration order = priority). */
  detects?(service: ServiceHandle): boolean;

  /** Yield artifacts. Implementations call executor methods — they
   *  never touch Docker/Oblien SDKs directly. The async iterable
   *  contract lets the orchestrator stream-pipe one at a time. */
  produce(
    service: ServiceHandle,
    executor: BackupExecutor,
    opts: ProducerOpts,
  ): AsyncIterable<Artifact>;

  /** Restore an artifact back into the service. Producer-specific
   *  because pg_restore differs from tar-extract. */
  restore(
    service: ServiceHandle,
    executor: BackupExecutor,
    artifact: ArtifactRef,
    opts: RestoreOpts,
  ): Promise<void>;
}

// ─── Destination (WHERE) ─────────────────────────────────────────────────────

export type DestinationCapability =
  | "streamingPut"
  | "streamingGet"
  | "multipart"
  | "presignedGet"
  | "rangedGet"
  | "presignedPut"
  | "quota"
  | "serverSideCopy";

export type DestinationKind =
  | "s3_compatible"
  | "sftp"
  | "openship_server"
  | "local"
  | "http_upload";

/** Managed object storage control plane. Only setup may create a bucket. */
export interface ManagedBackupStorage {
  readonly region: string;
  readonly endpoint: string | null;
  provision(bucket: string): Promise<void>;
  credentials(bucket: string): Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    expiration?: Date;
  }>;
}

/** Validated row shape passed to a DestinationFactory. The destination
 *  module decrypts its own secrets at construction time and discards
 *  the plaintext immediately. */
export interface BackupDestinationRow {
  /** Trusted execution policy, injected by the control plane at use time.
   * Never persisted or accepted from a destination's configuration. */
  publicNetworkOnly?: boolean;
  id: string;
  organizationId: string;
  name: string;
  kind: DestinationKind;
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  pathPrefix: string | null;
  sshHost: string | null;
  sshPort: number | null;
  sshUser: string | null;
  /** Existing host identity pinned on a saved server; never discard it when
   * hydrating an openship_server destination. Base64 SSH public host key. */
  sshHostKey?: string | null;
  /** When kind="openship_server" this is the user's servers.id. The
   *  apps/api layer hydrates SSH creds from that server BEFORE handing
   *  the row to resolveDestination — the adapter never queries the DB. */
  serverId?: string | null;
  /** Server-only, refreshable bucket credentials for a linked cloud account. */
  s3Credentials?: () => ReturnType<ManagedBackupStorage["credentials"]>;
  /** Manual credential ciphertexts are decrypted by the destination adapter. */
  accessKeyIdEnc: string | null;
  secretAccessKeyEnc: string | null;
  sftpPasswordEnc: string | null;
  sftpPrivateKeyEnc: string | null;
  sftpKeyPassphraseEnc: string | null;
}

export interface PutOpts {
  /** Known byte size when available (S3 multipart threshold etc.). */
  size?: number;
  contentType?: string;
  /** Pre-computed sha256 hex. A GATE, not a hint: a destination that can check
   *  it must refuse the object on mismatch rather than land it (see local.put).
   *  Only settable when the caller holds the whole body — the run manifest. A
   *  streamed artifact's digest doesn't exist until its bytes have already left,
   *  so integrity there runs the other way round: `PutResult.etag` is compared
   *  against the digest computed in flight (see uploadArtifact). */
  sha256?: string;
  /** Free-form object metadata stored alongside (S3 x-amz-meta-*,
   *  SFTP ignores). */
  metadata?: Record<string, string>;
}

export interface PutResult {
  bytesWritten: number;
  /** Provider-supplied ETag or equivalent. */
  etag?: string;
}

export interface HeadInfo {
  sizeBytes: number;
  etag?: string;
  uploadedAt: Date;
  metadata?: Record<string, string>;
}

export interface ListPage {
  entries: Array<{ key: string; size: number; uploadedAt: Date }>;
  nextContinuationToken?: string;
}

export interface ListOpts {
  limit?: number;
  continuationToken?: string;
}

/** Operations scoped to one incremental artifact, including its reuse checks. */
export interface BackupUploadSession {
  put: BackupDestination["put"];
  head: BackupDestination["head"];
  /** Read exactly one bounded stored block; reject shorter or longer objects. */
  readBlock(key: string, size: number): Promise<Buffer>;
}

/** Destination — the storage-backend axis. */
export interface BackupDestination {
  readonly kind: DestinationKind;
  readonly capabilities: ReadonlySet<DestinationCapability>;

  /** Verify the destination is reachable + writable. Probes by writing
   *  + reading + deleting a tiny object. Called from controller
   *  before saving credentials and periodically by a sweep. */
  preflight(): Promise<{ ok: true } | { ok: false; reason: string }>;

  put(key: string, body: Readable, opts: PutOpts): Promise<PutResult>;
  withUploadSession?<T>(work: (session: BackupUploadSession) => Promise<T>): Promise<T>;
  /** Ranges require the rangedGet capability; offsets are inclusive. */
  get(key: string, options?: { range?: { start: number; end: number } }): Promise<Readable>;
  head(key: string): Promise<HeadInfo | null>;
  list(prefix: string, opts?: ListOpts): Promise<ListPage>;
  delete(key: string): Promise<void>;
  deleteMany(keys: string[]): Promise<{
    deleted: string[];
    failed: Array<{ key: string; error: string }>;
  }>;

  /** Mint a presigned GET URL — used so cloud workspaces can fetch
   *  artifacts directly during restore instead of proxying through
   *  the API host. Only implemented when capabilities include
   *  `presignedGet`. */
  presignGet?(key: string, ttlSec: number): Promise<string>;
  presignPut?(key: string, ttlSec: number, opts?: { contentType?: string }): Promise<string>;
}

export type DestinationFactory = (row: BackupDestinationRow) => BackupDestination;

// ─── Trigger (WHEN) ──────────────────────────────────────────────────────────

export type TriggerSource = "manual" | "cron" | "webhook" | "pre_deploy";

/** The orchestrator's only input besides the policy id. Triggers funnel
 *  through `orchestrator.runBackup(policyId, trigger)` regardless of
 *  source — adding a new trigger doesn't change the orchestrator. */
export interface BackupTrigger {
  source: TriggerSource;
  /** Who initiated. For cron/webhook this is the policy's createdBy. */
  userId: string;
  /** Client IP when applicable (manual + webhook). */
  clientIp?: string;
  /** Free-form per-trigger context recorded for audit. */
  metadata?: Record<string, unknown>;
}

// ─── Manifest ────────────────────────────────────────────────────────────────

/** Recorded as `manifest.json` at the root of every backup run's
 *  destination directory. Self-contained: anyone with destination
 *  access can hand-restore by reading this file. */
export interface BackupManifest {
  version: 1 | 2;
  runId: string;
  projectId: string;
  projectSlug: string;
  serviceId: string;
  serviceName: string;
  serviceImage: string | null;
  capturedAt: string;
  artifacts: Array<{
    name: string;
    key: string;
    sizeBytes: number;
    sha256: string;
    payloadKind: PayloadKind;
    metadata: Record<string, unknown>;
  }>;
  /** Env var keys captured at backup time (values are NEVER recorded
   *  in the manifest — secrets stay in encrypted DB columns). */
  envVarKeys: string[];
  /** Service-level config snapshot for restore-correctness checks. */
  serviceConfig: {
    image: string | null;
    ports: string[];
    command: string | null;
    environmentKeys: string[];
  };
}
