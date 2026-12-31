import { AppError, mapConcurrent } from "@repo/core";

/** Limit each queue to four claims and drain started tasks before the next sweep. */
export async function processPending<T>(pending: readonly T[], run: (row: T) => Promise<void>) {
  await mapConcurrent(pending, 4, run);
}

export function isPermanentQueueError(error: unknown) {
  return (
    error instanceof AppError && error.statusCode < 500 && ![408, 429].includes(error.statusCode)
  );
}

/** Renew a claimed row until work finishes or the database revokes ownership.
 * Some controllers renew by claiming again. Drain that call before releasing
 * the row so a late renewal cannot reclaim completed work. */
export function startLeaseRenewal(
  renew: () => Promise<object | boolean | undefined>,
  reportError: (error: unknown) => void,
  intervalMs = 30_000,
) {
  let lost = false;
  let pending: Promise<void> | undefined;

  async function refresh() {
    try {
      if (!(await renew())) lost = true;
    } catch (error) {
      lost = true;
      reportError(error);
    }
  }

  const timer = setInterval(() => {
    if (lost || pending) return;
    pending = refresh().finally(() => {
      pending = undefined;
    });
  }, intervalMs);
  timer.unref?.();

  return {
    get lost() {
      return lost;
    },
    invalidate() {
      lost = true;
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}
