/**
 * Read-only Loki client: one query_range call with a server-built selector.
 * Nothing here accepts LogQL from a caller.
 */
import type { ShipLogLine } from "@repo/contracts";
import { ShipUpstreamError } from "./ship-directory";
import { nanosToIso } from "./ship-scope";

const REQUEST_TIMEOUT_MS = 20_000;

interface LokiStream {
  stream?: Record<string, string>;
  values?: unknown;
}

export async function queryLokiRange(options: {
  baseUrl: string;
  query: string;
  startNs: bigint;
  endNs: bigint;
  limit: number;
  direction: "backward" | "forward";
  fetch?: typeof globalThis.fetch;
}): Promise<ShipLogLine[]> {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const url = new URL(`${options.baseUrl.replace(/\/+$/, "")}/loki/api/v1/query_range`);
  url.searchParams.set("query", options.query);
  url.searchParams.set("start", options.startNs.toString());
  url.searchParams.set("end", options.endNs.toString());
  url.searchParams.set("limit", String(options.limit));
  url.searchParams.set("direction", options.direction);

  let response: Response;
  try {
    response = await doFetch(url.href, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new ShipUpstreamError("Loki is unreachable");
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
    throw new ShipUpstreamError(`Loki query failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const body = (await response.json().catch(() => null)) as
    | { status?: string; data?: { resultType?: string; result?: unknown } }
    | null;
  if (body?.status !== "success" || body.data?.resultType !== "streams" || !Array.isArray(body.data.result))
    throw new ShipUpstreamError("Loki returned an unexpected response");

  const lines: Array<ShipLogLine & { ns: bigint }> = [];
  for (const stream of body.data.result as LokiStream[]) {
    const labels = stream.stream ?? {};
    if (!Array.isArray(stream.values)) continue;
    for (const value of stream.values) {
      if (!Array.isArray(value) || typeof value[0] !== "string" || typeof value[1] !== "string") continue;
      if (!/^\d{1,19}$/.test(value[0])) continue;
      const ns = BigInt(value[0]);
      lines.push({
        ns,
        ts: value[0],
        time: nanosToIso(ns),
        pod: labels.pod ?? null,
        container: labels.container ?? null,
        line: value[1],
      });
    }
  }
  // Loki orders within a stream; merge streams oldest first.
  lines.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0));
  const kept = options.direction === "backward" ? lines.slice(-options.limit) : lines.slice(0, options.limit);
  return kept.map(({ ns: _ns, ...line }) => line);
}
