/**
 * VolumeCopyProducer — the universal fallback. Tars every backupable
 * volume (named + bind) into one artifact per volume.
 *
 * For services without a specialized DB producer, this is what runs. Crash-consistent
 * by default — the service keeps running during the copy, so the bytes are whatever the
 * filesystem looked like across the walk, not at one instant. Pass `quiesce` to freeze
 * the service container once across all selected volumes. Each artifact
 * records the capture mode under `metadata.consistency`.
 *
 * Restore = receiveStream into the same volume id. Producer-side
 * decisions: clear the target before extracting (assumes the user
 * intends a full replace, not a merge), wait for the service to
 * report running again after the parent orchestrator restarts it.
 */

import { validatePolicyPayload } from "@repo/core";
import type { Readable } from "node:stream";
import { recordedCodec } from "../common/dump-pipeline";
import { matchPolicySource } from "../common/source-match";
import { sourceArchiveName } from "../common/source-names";
import { yieldArtifact } from "../common/artifact-stream";
import { registerProducer } from "../registry";
import type {
  Artifact,
  ArtifactRef,
  BackupExecutor,
  BackupProducer,
  ProducerOpts,
  RestoreOpts,
  ServiceHandle,
} from "../types";

class VolumeCopyProducerImpl implements BackupProducer {
  readonly kind = "volume" as const;

  // No detects() — this producer is the registry's fallback when
  // nothing else matches, picked explicitly by resolveProducerForService.

  async *produce(
    service: ServiceHandle,
    executor: BackupExecutor,
    opts: ProducerOpts,
  ): AsyncIterable<Artifact> {
    if (opts.sqlitePaths !== undefined) {
      const invalid = validatePolicyPayload(this.kind, { ...opts });
      if (invalid) throw new Error(invalid);
      if (executor.runtimeName !== "docker" || !executor.defersDestinationWrite)
        throw new Error("SQLite snapshots require a Docker runtime with staged volume restores.");
    }
    const sources = await executor.listSources(service);
    if (sources.length === 0) {
      // Used to `return` here, which the orchestrator recorded as a SUCCESSFUL
      // zero-artifact run — a nightly schedule reporting green while backing up
      // nothing at all (#611). "Nothing to back up" is not a successful backup; it
      // means we could not find the data, and the operator has to hear that.
      //
      // The container id is in the message because it is the whole diagnosis. With
      // one, the live container was inspected and genuinely has no volume or bind
      // mounts. Without one, we only ever saw the service row's `volumes` column,
      // which is empty for services Openship adopted rather than deployed (the
      // control plane's own compose stack is the reported case: its rows are
      // created from running containers and carry no volume specs).
      throw new Error(
        `Nothing to back up: no volumes or bind mounts found for service "${service.name}". ` +
          (service.containerId
            ? `Its live container (${service.containerId.slice(0, 12)}) reports no volume or bind ` +
              `mounts, so there is no persistent data here to capture.`
            : `No container was resolved for it, so only the service's recorded volumes could be ` +
              `checked and it has none. If this service does hold data, redeploy it so Openship ` +
              `records its volumes, or point the policy at a database payload instead of a volume ` +
              `snapshot.`),
      );
    }

    const requested = opts.sourceIds?.length ? opts.sourceIds.map(id => {
      const source = matchPolicySource(sources, id);
      if (!source || source.type === "tmpfs") {
        throw new Error(`Selected backup source "${id}" is missing, ambiguous, or temporary on service "${service.name}". No partial snapshot was captured.`);
      }
      return source;
    }) : sources.filter(source => source.type !== "tmpfs");
    // A volume mounted at two paths is still one store, not two artifacts.
    const selected = [...new Map(requested.map(source => [`${source.type}:${source.source}`, source])).values()];

    // Every candidate filtered out is the same failure one step later: an explicit
    // `sourceIds` that matches nothing, or a service whose only mounts are tmpfs
    // (never backupable — the data is gone when the container stops).
    if (selected.length === 0) {
      const available = sources.map((s) => `${s.id} (${s.type})`).join(", ");
      throw new Error(
        `Nothing to back up for service "${service.name}": ` +
          (opts.sourceIds && opts.sourceIds.length > 0
            ? `the policy selects ${opts.sourceIds.join(", ")}, none of which is a source on this ` +
              `service. Available: ${available}.`
            : `its only mounts are tmpfs, which hold no data across a restart. Found: ${available}.`),
      );
    }

    if (opts.sqlitePaths && selected[0]?.type !== "volume")
      throw new Error("SQLite snapshots require a named Docker volume.");

    const compression = opts.compression ?? "zstd";
    let resume: (() => Promise<void>) | undefined;
    if (opts.quiesce) {
      if (!executor.pauseForBackup) {
        throw new Error("Quiesced volume backups require a Docker runtime that can pause the service.");
      }
      resume = await executor.pauseForBackup(service);
    }
    try {
      for (const source of selected) {
        const { stdout, awaitExit } = await executor.streamPath(service, source.id, {
          compression,
          exclude: opts.exclude,
          sqlitePaths: opts.sqlitePaths,
          expectedSource: { source: source.source, type: source.type },
        });

        yield* yieldArtifact({
          name: `volume-${sourceArchiveName(source.source)}.tar${
            compression === "zstd" ? ".zst" : compression === "gzip" ? ".gz" : ""
          }`,
          stream: stdout as unknown as Readable,
          payloadKind: "volume",
          sizeHint: source.sizeHint,
          metadata: {
            volumeId: source.id,
            volumeSource: source.source,
            volumeTarget: source.target,
            volumeType: source.type,
            compression,
            // Recorded so the artifact says what it IS, rather than leaving an operator to
            // assume. `crash` means the service kept writing while tar walked the tree —
            // usable for most payloads, and the reason a database deserves a logical dump
            // instead. `quiesced` means the container was frozen for the copy.
            consistency: resume ? "quiesced" : "crash",
            ...(opts.sqlitePaths ? { sqlitePaths: opts.sqlitePaths } : {}),
          },
        }, awaitExit, exit =>
          `tar exited ${exit.code} while backing up ${source.id}: ${exit.stderr.slice(0, 500)}`,
        );
      }
    } finally {
      // yieldArtifact drains or cancels the current helper before this runs,
      // including when the destination fails and closes the iterator at yield.
      await resume?.();
    }
  }

  async restore(
    service: ServiceHandle,
    executor: BackupExecutor,
    artifact: ArtifactRef,
    opts: RestoreOpts,
  ): Promise<void> {
    const volumeId =
      typeof artifact.metadata.volumeId === "string"
        ? (artifact.metadata.volumeId as string)
        : null;
    if (!volumeId) {
      throw new Error(
        `Artifact ${artifact.key} cannot restore: metadata.volumeId missing. ` +
          `This artifact may have been produced by a different producer.`,
      );
    }
    if (artifact.metadata.sqlitePaths !== undefined &&
        (executor.runtimeName !== "docker" || !executor.defersDestinationWrite || !opts.beforeReplace ||
         !artifact.sha256 || opts.clearTarget === false))
      throw new Error("SQLite snapshots require a checked, staged replacement of the complete Docker volume.");
    const stream = await artifact.open();
    await executor.receiveStream(service, volumeId, stream, {
      // Through the recorded-codec reader rather than a cast: the cast trusted jsonb to
      // hold one of three strings, and anything else (a typo in a hand-written policy,
      // a value from a newer build) reached the restore helper as a codec it cannot
      // build a pipeline for. `recordedCodec` maps the unknown to `zstd` — the only
      // safe guess, and for the same documented reason.
      compression: recordedCodec(artifact.metadata.compression),
      recordedVolume: artifact.metadata,
      clearTarget: opts.clearTarget ?? true,
      signal: opts.signal,
      // Only a receiver that stages can run this before the destination changes.
      // Others write as they read, so they keep the streaming check instead.
      beforeReplace: executor.defersDestinationWrite ? opts.beforeReplace : undefined,
    });
  }
}

export const VolumeCopyProducer = new VolumeCopyProducerImpl();

// Self-registration. Producers are picked in registration order, so
// VolumeCopyProducer is registered FIRST as the fallback. DB-specific
// producers in Chunk 3 register before it via the registry's
// "registration order = detect priority" rule — they'll need to call
// registerProducer before this module's index.ts seeds the fallback.
registerProducer(VolumeCopyProducer);
