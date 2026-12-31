import { reportCaughtError } from "@repo/core/diagnostics";
import type { BackupRestore, repos } from "@repo/db";

/** Hash streams cannot await storage. Keep one writer and at most one newer sample. */
export function progressWriter<T>(write: (sample: T) => Promise<unknown>) {
  let pending: T | undefined;
  let active: Promise<void> | undefined;
  let last = -Infinity;
  async function drain() {
    while (pending !== undefined) {
      const next = pending;
      pending = undefined;
      try {
        await Promise.resolve().then(() => write(next));
      } catch (error) {
        reportCaughtError(error, "platform/engine/modules/backups/progress");
      }
    }
    active = undefined;
  }
  return {
    report(sample: T, final = false) {
      const now = Date.now();
      if (!final && now - last < 1_000) return;
      last = now;
      pending = sample;
      active ??= drain();
    },
    flush: () => active,
  };
}

type Sample = Parameters<typeof repos.backupRestore.recordProgress>[1];
const STALE_MS = 10_000;

export function restoreProgress(phase: Sample["phase"], totalBytes: number, persist: (sample: Sample) => Promise<unknown>) {
  let previous: Sample | undefined;
  const writer = progressWriter<Sample>(async sample => {
    if (previous && sample.bytesProcessed < totalBytes) {
      const elapsed = sample.sampledAt - previous.sampledAt;
      const delta = sample.bytesProcessed - previous.bytesProcessed;
      if (elapsed >= 1_000 && elapsed < STALE_MS && delta > 0)
        sample.etaSeconds = Math.ceil((totalBytes - sample.bytesProcessed) / delta * elapsed / 1_000);
    }
    previous = sample;
    await persist(sample);
  });
  return (bytesProcessed: number) => {
    if (totalBytes > 0 && bytesProcessed <= totalBytes)
      writer.report({ phase, totalBytes, bytesProcessed, sampledAt: Date.now() }, bytesProcessed === totalBytes);
  };
}

/** Only byte processing is measurable. Confirmation, replay and restart have no ETA. */
export function presentRestoreProgress(row: BackupRestore) {
  if (!row.meta || !("_byteProgress" in row.meta)) return {};
  const { _byteProgress, ...meta } = row.meta;
  const sample = _byteProgress as Partial<Sample> | null;
  if (row.cancelRequested || !sample || sample.phase !== row.status ||
      (sample.phase !== "preparing" && sample.phase !== "applying")) return { meta };
  const { phase, bytesProcessed, totalBytes, sampledAt, etaSeconds } = sample;
  if (typeof bytesProcessed !== "number" || typeof totalBytes !== "number" ||
      totalBytes <= 0 || bytesProcessed < 0 || bytesProcessed > totalBytes) return { meta };
  const age = Date.now() - (sampledAt ?? 0);
  return { meta, progress: {
    phase, bytesProcessed, totalBytes,
    percent: Math.floor(100 * bytesProcessed / totalBytes),
    ...(age >= 0 && age < STALE_MS && bytesProcessed < totalBytes && typeof etaSeconds === "number" && { etaSeconds }),
  } };
}
