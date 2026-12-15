import type Dockerode from "dockerode";
import { setTimeout as delay } from "node:timers/promises";
import { isRuntimeNotFoundError } from "../system/errors";

/** Slack after Docker's configured grace so the silent stop response can arrive. */
export const DOCKER_STOP_DEADLINE_MARGIN_MS = 30_000;

export const DOCKER_STOP_DEADLINE_FALLBACK_MS = 600_000;
const MAX_TIMER_MS = 2_147_483_647;

/** Cover Docker's grace without shortening a longer client timeout or overflowing a Node timer. */
export function dockerStopDeadlineMs({
  graceSeconds = 0,
  modemTimeoutMs = 0,
}: { graceSeconds?: number; modemTimeoutMs?: number } = {}): number {
  const current = Number.isFinite(modemTimeoutMs) && modemTimeoutMs >= 1
    ? modemTimeoutMs
    : DOCKER_STOP_DEADLINE_FALLBACK_MS;
  const needed = Number.isFinite(graceSeconds) && graceSeconds > 0
    ? graceSeconds * 1_000 + DOCKER_STOP_DEADLINE_MARGIN_MS
    : 0;
  return Math.min(MAX_TIMER_MS, Math.ceil(Math.max(current, needed)));
}

/** Whole seconds from inspect. Absent and unreadable values stay unset. Zero is kept. */
export function containerStopGraceSeconds(inspected: {
  Config?: object | null;
}): number | undefined {
  const value = (inspected.Config as { StopTimeout?: unknown } | null | undefined)?.StopTimeout;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/** docker-modem reads the receiver's timeout. Scope it to this stop without
 * mutating the transport shared by concurrent requests or replacing its hooks. */
function containerForStop(container: Dockerode.Container, graceSeconds?: number): Dockerode.Container {
  const modem = container.modem as { timeout?: number } | undefined;
  if (!modem) return container;
  const timeout = dockerStopDeadlineMs({ graceSeconds, modemTimeoutMs: modem.timeout });
  if (timeout === modem.timeout) return container;
  const scoped = Object.create(modem, { timeout: { value: timeout } });
  return Object.create(container, { modem: { value: scoped } });
}

/** Docker's one retryable removal conflict. Other 409s remain real failures. */
export function isDockerRemovalInProgress(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { statusCode?: number; status?: number; message?: string };
  return (
    (value.statusCode ?? value.status) === 409 &&
    typeof value.message === "string" &&
    /removal of container .+ is already in progress/i.test(value.message)
  );
}

/** Docker owns the image's stop signal and configured/default grace period.
 * A failed graceful stop is never permission to force-kill a live database.
 * The call does not pass `t`: that query would replace the grace already
 * stored on the container, including Docker's 10s default. */
export async function gracefulStopBeforeRemoval(
  container: Dockerode.Container,
  signal?: AbortSignal,
  graceSeconds?: number,
): Promise<void> {
  const target = containerForStop(container, graceSeconds);
  try {
    // No `t`. Docker keeps the container's StopTimeout, and only this request's
    // inactivity timer is widened to cover it.
    if (signal) await target.stop({ abortSignal: signal });
    else await target.stop();
  } catch (error) {
    if (
      (error as { statusCode?: number } | null)?.statusCode !== 304 &&
      !isRuntimeNotFoundError(error)
    )
      throw error;
  }
}

/** Short IDs and names are mutable references across container handovers. */
export function isExactContainerId(id: string | undefined): boolean {
  return /^[a-f0-9]{64}$/.test(id ?? "");
}

/** Removal can outlive the caller's teardown ceiling. Join that operation by
 * exact ID; never delete or inspect a successor that reused the old name. */
export async function removeDockerContainer(
  docker: Pick<Dockerode, "getContainer">,
  reference: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    assertAccess?: (containerId: string) => Promise<void>;
  } = {},
): Promise<void> {
  let timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error("Container removal requires a positive timeout.");
  options.signal?.throwIfAborted();
  const deadline = new AbortController();
  const expire = () =>
    deadline.abort(
      new Error(
        `Container removal did not finish within ${timeoutMs}ms; the old container's removal is still unconfirmed.`,
      ),
    );
  let timer = setTimeout(expire, Math.min(timeoutMs, MAX_TIMER_MS));
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const request = <T>(work: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    // Some older socket/bridge transports ignore abortSignal. Still bound how
    // long this worker waits; Docker may finish its accepted remove afterward.
    return Promise.race([aborted, work()]);
  };
  try {
    let inspected: Dockerode.ContainerInspectInfo;
    try {
      inspected = await request(() =>
        docker.getContainer(reference).inspect({ abortSignal: signal }),
      );
    } catch (error) {
      if (isRuntimeNotFoundError(error)) return;
      throw error;
    }
    if (!isExactContainerId(inspected.Id))
      throw new Error("Cannot verify the exact container identity before removal.");
    const id = inspected.Id;
    // A configured graceful shutdown may take longer than the removal wait.
    // Preserve that allowance; only an explicit caller deadline overrides it.
    const graceSeconds = containerStopGraceSeconds(inspected);
    const graceMs = (graceSeconds ?? 0) * 1_000;
    if (options.timeoutMs === undefined && Number.isFinite(graceMs) && graceMs > 0) {
      timeoutMs += graceMs;
      clearTimeout(timer);
      timer = setTimeout(expire, Math.min(timeoutMs, MAX_TIMER_MS));
      timer.unref?.();
    }
    await request(async () => options.assertAccess?.(id));
    const container = docker.getContainer(id);
    if (inspected.State?.Status !== "removing") {
      try {
        await request(() => gracefulStopBeforeRemoval(container, signal, graceSeconds));
        await request(() => container.remove({ force: true, abortSignal: signal }));
      } catch (error) {
        if (isRuntimeNotFoundError(error)) return;
        if (!isDockerRemovalInProgress(error)) throw error;
      }
    }
    while (true) {
      try {
        await request(() => container.inspect({ abortSignal: signal }));
      } catch (error) {
        if (isRuntimeNotFoundError(error)) return;
        throw error;
      }
      await delay(250, undefined, { signal });
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
