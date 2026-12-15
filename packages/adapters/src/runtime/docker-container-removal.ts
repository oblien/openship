import type Dockerode from "dockerode";
import { setTimeout as delay } from "node:timers/promises";
import { isRuntimeNotFoundError } from "../system/errors";

/** Slack after Docker's configured grace so the silent stop response can arrive. */
export const DOCKER_STOP_DEADLINE_MARGIN_MS = 30_000;

/**
 * Finite client budget when the container has no positive grace and the shared
 * client has no positive timeout. Matches the SSH and cloud inactivity timeout.
 * Zero would disable docker-modem's timer for every later request on a shared client.
 */
export const DOCKER_STOP_DEADLINE_FALLBACK_MS = 600_000;

/** Node's timer ceiling. A longer value overflows and fires immediately. */
const MAX_STOP_DEADLINE_MS = 2_147_483_647;

export type DockerStopDeadline = {
  /** Container Config.StopTimeout, in seconds. Absent uses Docker's default; zero stays an immediate stop. */
  graceSeconds?: number;
  marginMs?: number;
  fallbackMs?: number;
  modemTimeoutMs?: number;
};

function finiteMilliseconds(value: number | undefined, fallback: number, allowZero: boolean): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (allowZero ? value < 0 : value <= 0) return fallback;
  return value;
}

/**
 * How long this one stop request may stay silent. A configured grace widens the
 * budget by that many seconds plus margin. Every other path keeps a finite
 * fallback, and an already longer client timeout is left as it is.
 */
export function dockerStopDeadlineMs(input: DockerStopDeadline = {}): number {
  const marginMs = finiteMilliseconds(input.marginMs, DOCKER_STOP_DEADLINE_MARGIN_MS, true);
  const fallbackMs = Math.min(
    MAX_STOP_DEADLINE_MS,
    finiteMilliseconds(input.fallbackMs, DOCKER_STOP_DEADLINE_FALLBACK_MS, false),
  );
  const graceMs =
    typeof input.graceSeconds === "number" && Number.isFinite(input.graceSeconds) && input.graceSeconds > 0
      ? input.graceSeconds * 1_000
      : 0;
  const needed = graceMs > 0 ? graceMs + marginMs : 0;
  const current =
    typeof input.modemTimeoutMs === "number" && Number.isFinite(input.modemTimeoutMs) && input.modemTimeoutMs > 0
      ? input.modemTimeoutMs
      : 0;
  const deadline = Math.max(needed, current || fallbackMs);
  if (!Number.isFinite(deadline) || deadline <= 0) return fallbackMs;
  return Math.min(Math.floor(deadline), MAX_STOP_DEADLINE_MS);
}

/** Whole seconds from inspect. Absent and unreadable values stay unset. Zero is kept. */
export function containerStopGraceSeconds(inspected: {
  Config?: object | null;
}): number | undefined {
  const value = (inspected.Config as { StopTimeout?: unknown } | null | undefined)?.StopTimeout;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

type StopModem = {
  timeout?: number;
  dial?: (...args: unknown[]) => unknown;
};

function modemTimeoutMs(modem: StopModem | undefined): number | undefined {
  const timeout = modem?.timeout;
  return typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : undefined;
}

/**
 * docker-modem applies `modem.timeout` as an inactivity timer on every request,
 * and container.stop() sends nothing until the process exits. Copy the modem and
 * raise that timer for this request only. The shared client stays unchanged, and
 * the copy never uses 0, which would turn the timer off.
 */
function containerForStop(container: Dockerode.Container, deadlineMs: number): Dockerode.Container {
  const modem = container.modem as StopModem | undefined;
  const current = modemTimeoutMs(modem);
  if (
    !modem ||
    typeof modem.dial !== "function" ||
    !container.id ||
    (current !== undefined && current >= deadlineMs)
  ) {
    return container;
  }
  const scoped = Object.assign(Object.create(Object.getPrototypeOf(modem)), modem) as StopModem;
  scoped.timeout = deadlineMs;
  const Ctor = container.constructor as new (modem: StopModem, id: string) => Dockerode.Container;
  return new Ctor(scoped, container.id);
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
  deadline?: DockerStopDeadline,
): Promise<void> {
  const target = containerForStop(
    container,
    dockerStopDeadlineMs({
      graceSeconds: deadline?.graceSeconds,
      marginMs: deadline?.marginMs,
      fallbackMs: deadline?.fallbackMs,
      modemTimeoutMs: modemTimeoutMs(container.modem as StopModem | undefined),
    }),
  );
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

/** Removal can outlive the caller's teardown ceiling. Join that operation by
 * exact ID; never delete or inspect a successor that reused the old name. */
export async function removeDockerContainer(
  docker: Pick<Dockerode, "getContainer">,
  reference: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    assertAccess?: (containerId: string) => Promise<void>;
    /** Overrides for the client-side stop inactivity budget. Production omits this. */
    stopDeadline?: Pick<DockerStopDeadline, "marginMs" | "fallbackMs">;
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
  let timer = setTimeout(expire, timeoutMs);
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
    if (!/^[a-f0-9]{64}$/.test(inspected.Id ?? ""))
      throw new Error("Cannot verify the exact container identity before removal.");
    const id = inspected.Id;
    // A configured graceful shutdown may take longer than the removal wait.
    // Preserve that allowance; only an explicit caller deadline overrides it.
    const graceSeconds = containerStopGraceSeconds(inspected);
    const graceMs = (graceSeconds ?? 0) * 1_000;
    if (options.timeoutMs === undefined && Number.isFinite(graceMs) && graceMs > 0) {
      timeoutMs += graceMs;
      clearTimeout(timer);
      timer = setTimeout(expire, Math.min(timeoutMs, 2_147_483_647));
      timer.unref?.();
    }
    await request(async () => options.assertAccess?.(id));
    const container = docker.getContainer(id);
    if (inspected.State?.Status !== "removing") {
      try {
        await request(() =>
          gracefulStopBeforeRemoval(container, signal, {
            graceSeconds,
            marginMs: options.stopDeadline?.marginMs,
            fallbackMs: options.stopDeadline?.fallbackMs,
          }),
        );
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
