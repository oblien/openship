import { setTimeout as sleep } from "node:timers/promises";

// Retry-After permits seconds or an HTTP date. Never forward an arbitrary header.
export function oblienRetryAfter(value: string | null) {
  const delay = value === null ? NaN : /^\d+$/.test(value)
    ? Number(value)
    : /^[A-Za-z]{3}, /.test(value) ? Math.ceil((Date.parse(value) - Date.now()) / 1000) : NaN;
  return Number.isSafeInteger(delay) && delay >= 0 && delay <= 86400 ? delay : undefined;
}

/** Retry one explicit gateway throttle inside the original deadline. Quotas,
 * ambiguous failures and other writes must retain their normal error handling. */
export async function withOblienThrottleRetry(
  request: { method: string; path: string; headers?: Headers },
  signal: AbortSignal,
  attempt: () => Promise<{ response: Response; body: unknown }>,
) {
  const result = await attempt();
  if (result.response.status !== 429) return result;
  const error = result.body as { code?: unknown; error?: unknown } | null;
  if ((error?.code ?? error?.error) !== "rate_limit") return result;
  const keyedMail = request.method === "POST" && /^\/mail\/[^/]+\/messages$/.test(request.path)
    && request.headers?.get("Idempotency-Key");
  if (request.method !== "GET" && !keyedMail) return result;

  const seconds = oblienRetryAfter(result.response.headers.get("Retry-After"));
  if (seconds === undefined || seconds > 5) return result;
  await sleep(seconds * 1000 + 50 + Math.floor(Math.random() * 200), undefined, { signal });
  signal.throwIfAborted();
  return attempt();
}
