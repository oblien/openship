import { readBoundedResponseText } from "@repo/core/bounded-response";

export async function publicCatalogJson<T>(
  url: string | URL,
  limit: number,
  signal: AbortSignal,
): Promise<T> {
  const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
  if (!response.ok) throw new Error("Public cloud catalog request failed.");
  return JSON.parse(await readBoundedResponseText(response, limit, "Public cloud catalog"));
}

// Providers can return equivalent meters more than once. A conflicting rate,
// a missing meter or a malformed value must never become a zero-dollar estimate.
export function optionalCatalogRate(values: (number | string | undefined)[]) {
  const rates = new Set(values.map(Number));
  const [rate] = rates;
  return rates.size === 1 && Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

export function catalogRate(values: (number | string | undefined)[]) {
  const rate = optionalCatalogRate(values);
  if (rate === undefined) throw new Error("The catalog has no unambiguous price for this meter.");
  return rate;
}
