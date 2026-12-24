import { setTimeout as sleep } from "node:timers/promises";
import type { RequestOptions } from "oblien";

const MAX_RETRY_AFTER_SECONDS = 5;

// Accept only whole seconds or a canonical HTTP date. Date.parse alone also
// accepts partial dates and unrelated strings containing numbers.
export function oblienRetryAfter(value: string | null) {
  if (!value) return;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return seconds <= 86_400 ? seconds : undefined;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return;
  const seconds = Math.ceil((date.getTime() - Date.now()) / 1000);
  return seconds >= 0 && seconds <= 86_400 ? seconds : undefined;
}

type OblienRequest = Pick<RequestOptions, "method" | "path" | "signal"> & { headers?: Headers };

function canReplay({ method, path, headers }: OblienRequest) {
  if (method === "GET") return true;
  // Only this SDK write has a provider-enforced tenant + message key.
  return method === "POST" && /^\/mail\/[A-Za-z0-9_-]+\/messages$/.test(path)
    && /^[!-~]{1,128}$/.test(headers?.get("Idempotency-Key") ?? "");
}

/** Both attempts and the wait share one deadline. Never replay a network
 * failure, a quota refusal, or a response without an explicit gateway delay. */
export async function withOblienThrottleRetry(
  request: OblienRequest,
  timeoutMs: number,
  attempt: (signal: AbortSignal) => Promise<{ response: Response; body: unknown }>,
) {
  const deadline = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const replayable = canReplay(request);
  const result = await attempt(signal);
  if (!replayable || result.response.status !== 429) return result;
  const error = result.body as { code?: unknown; error?: unknown } | null;
  if ((error?.code ?? error?.error) !== "rate_limit") return result;

  const seconds = oblienRetryAfter(result.response.headers.get("Retry-After"));
  if (seconds === undefined || seconds > MAX_RETRY_AFTER_SECONDS) return result;
  const delayMs = seconds * 1000 + 50 + Math.floor(Math.random() * 200);
  if (performance.now() + delayMs >= deadline) return result;
  await sleep(delayMs, undefined, { signal });
  signal.throwIfAborted();
  return performance.now() < deadline ? attempt(signal) : result;
}
