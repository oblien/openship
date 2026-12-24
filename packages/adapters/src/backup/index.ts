/**
 * Public surface of the backup adapter package.
 *
 * Importing this module triggers self-registration of every shipped
 * executor / producer / destination via side effects. Consumers
 * (the BackupOrchestrator in apps/api) just need to import this once
 * to make everything resolvable through the registry.
 *
 * Registration order matters for producers — the registry walks them
 * in registration order for auto-detection. Producers with `detects()`
 * regex matches (Chunk 3: pg-dump etc.) must register BEFORE the
 * fallback `volume` producer. We control that here by import order.
 */

// Types
export { CommandSourceBackupExecutor } from "./executors/command-source";
export { uploadIncrementalArtifact, headBackupArtifact, openBackupArtifact } from "./common/incremental";
export type { RecordedBackupArtifact } from "./common/incremental";
export type {
  ArtifactRef,
  Artifact,
  BackupDestination,
  BackupDestinationRow,
  ManagedBackupStorage,
  BackupExecutor,
  BackupManifest,
  BackupProducer,
  BackupSource,
  BackupTrigger,
  DestinationCapability,
  DestinationFactory,
  DestinationKind,
  ExecExitInfo,
  ExecuteCommandOpts,
  ExecutorFactory,
  HeadInfo,
  ListOpts,
  ListPage,
  ProducerOpts,
  PutOpts,
  PutResult,
  ReceiveStreamOpts,
  RestoreOpts,
  ServiceHandle,
  StreamPathOpts,
  TriggerSource,
} from "./types";

// The payload-kind union and everything the platform knows about each kind. Declared
// in `@repo/core` (see backup-catalog.ts) so the dashboard can read the same table;
// re-exported here so an adapter consumer has one import for the backup surface.
export {
  BACKUP_PAYLOADS,
  PAYLOAD_KINDS,
  PAYLOAD_KIND_AUTO,
  imageDetectableSpecs,
  isPayloadKind,
  isPolicyPayloadKind,
  operatorSelectableKinds,
  payloadSpec,
  payloadSpecs,
  PAYLOAD_COMPRESSION_CODECS,
  isPayloadCompression,
  requiresRestoreCommand,
  restoreAppliesAfterBounce,
  restoreClearsTarget,
  restoreNeedsLiveContainer,
  validatePolicyPayload,
  type BackupPayloadSpec,
  type PayloadCompression,
  type PayloadConfigKey,
  type PayloadKind,
  type PolicyPayloadKind,
} from "@repo/core";

// Registry accessors
export {
  listRegisteredDestinations,
  listRegisteredExecutors,
  listRegisteredProducers,
  registerDestination,
  registerExecutor,
  registerProducer,
  resolveDestination,
  resolveExecutor,
  resolveProducer,
  resolveProducerForService,
} from "./registry";

// Common helpers — re-exported for orchestrator use.
export { setBackupCredentialSecret } from "./common/credentials";
export { BACKUP_ENCRYPTION } from "./common/encryption";
export { HashingPassthrough } from "./common/sha256-stream";
export { artifactKey, manifestKey, runPrefix, type KeyParts } from "./common/key-builder";
export { safePipelineFragment } from "./common/dump-pipeline";
export { sanitizeProducerOpts } from "./common/producer-opts";
export { buildManifest, validateManifest } from "./common/manifest";
export { matchBackupSource } from "./common/source-match";
export {
  PRESERVED_ARTIFACT_METADATA_KEYS,
  REDACTED_USERINFO_MARKER,
  isRedactedCommand,
} from "./common/artifact-metadata";

// Single strategy-driven volume-transfer core (same/cross-daemon).
export {
  transferVolume,
  resolvePlan,
  type TransferMode,
  type TransferCompression,
  type TransferEndpoint,
  type TransferOptions,
  type TransferPlan,
  type TransferResult,
} from "./volume-transfer";

// ─── Side-effect imports: every adapter self-registers on load ──────────────
// DB-specific producers will land in Chunk 3 — import them ABOVE
// "./producers/volume" so they win autodetect priority.

// DB-specific producers — register BEFORE the volume fallback so
// their detects() wins for postgres/mysql/redis/mongo images.
import "./producers/pg-dump";
import "./producers/mysql-dump";
import "./producers/redis";
import "./producers/mongo";
import "./producers/custom-command";  // explicit-only, no detect
import "./producers/path";            // explicit-only, no detect
import "./producers/volume";          // universal fallback — LAST
import "./executors/docker";          // docker runtime → backup executor
import "./executors/bare";            // bare SSH host → backup executor (mail, etc.)
import "./destinations/local";        // local filesystem destination
import "./destinations/s3";           // S3-compatible (AWS/R2/Wasabi/B2/MinIO/...)
import "./destinations/sftp";         // SFTP + openship_server (shared impl)

// Other producers / executors / destinations land in later chunks via
// new side-effect imports here. Keep this section flat + ordered.
