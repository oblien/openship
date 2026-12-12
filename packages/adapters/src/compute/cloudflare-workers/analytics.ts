import { AppError, isValidCustomHostname, isWildcardHostname, mapConcurrent } from "@repo/core";
import { readBoundedResponseText } from "@repo/core/bounded-response";

const DAY = 86_400_000;
const unavailable = () =>
  new AppError(
    "Cloudflare analytics are unavailable. Check Analytics Read access and the selected time range.",
    502,
    "ANALYTICS_UPSTREAM_UNAVAILABLE",
  );

// GraphQL uses a different envelope than the v4 REST API, including error
// arrays on HTTP 200. A missing account or zone must not read as zero traffic.
async function analytics<T>(
  token: string,
  scope: "accounts" | "zones",
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  try {
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: "Bearer " + token.trim(), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const body = JSON.parse(
      await readBoundedResponseText(response, 2 * 1024 ** 2, "Cloudflare analytics"),
    );
    const data = body?.data?.viewer?.[scope];
    if (
      !response.ok ||
      body?.errors?.length ||
      !Array.isArray(data) ||
      data.length !== 1 ||
      !data[0]
    )
      throw unavailable();
    return data[0] as T;
  } catch {
    // A query can contain sensitive hostnames, and the upstream error can echo its arguments.
    throw unavailable();
  }
}

function count(value: number) {
  if (!Number.isFinite(value) || value < 0) throw unavailable();
  return value;
}

function timestamp(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw unavailable();
  return ms / 1000;
}

function range(from: number, to: number, max: number) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || to - from > max)
    throw new AppError("Choose a shorter Cloudflare analytics range.", 400, "ANALYTICS_RANGE");
  return { datetime_geq: new Date(from).toISOString(), datetime_lt: new Date(to).toISOString() };
}

const byTime = (a: { timestamp: number }, b: { timestamp: number }) => a.timestamp - b.timestamp;

/** Worker invocations exclude assets served without running code. They are
 * useful for workers.dev, but cannot supply visitor or bandwidth counts. */
export async function workerInvocations(
  token: string,
  account: string,
  script: string,
  from: number,
  to: number,
) {
  const hours = await analytics<{
    series: { sum: { requests: number }; dimensions: { datetimeHour: string } }[];
  }>(
    token,
    "accounts",
    `query WorkerTraffic($account: string!, $filter: AccountWorkersInvocationsAdaptiveFilter_InputObject!) {
    viewer { accounts(filter: {accountTag: $account}) {
      series: workersInvocationsAdaptive(limit: 1000, filter: $filter) {
        dimensions { datetimeHour } sum { requests }
      }
    } }
  }`,
    { account, filter: { scriptName: script, ...range(from, to, 31 * DAY) } },
  );
  if (!Array.isArray(hours.series)) throw unavailable();
  return hours.series
    .map((row) => ({
      timestamp: timestamp(row.dimensions.datetimeHour),
      requests: count(row.sum.requests),
    }))
    .sort(byTime);
}

// Keep each query within the shortest zone query window. Every series is
// restricted to end-user requests to ONE previously verified project alias.
async function zoneQueries<T>(
  token: string,
  zoneId: string,
  hostname: string,
  from: number,
  to: number,
  selections: string,
) {
  if (!isValidCustomHostname(hostname) || isWildcardHostname(hostname) || !zoneId)
    throw unavailable();
  range(from, to, 31 * DAY);
  const query = `query ZoneTraffic($zone: string!, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject!) {
    viewer { zones(filter: {zoneTag: $zone}) { ${selections} } }
  }`;
  const windows = Array.from({ length: Math.ceil((to - from) / DAY) }, (_, i) => from + i * DAY);
  return mapConcurrent(windows, 3, (start) =>
    analytics<T>(token, "zones", query, {
      zone: zoneId,
      filter: {
        clientRequestHTTPHost: hostname,
        requestSource: "eyeball",
        ...range(start, Math.min(start + DAY, to), DAY),
      },
    }),
  );
}

export async function cloudflareZoneTraffic(
  token: string,
  zoneId: string,
  hostname: string,
  from: number,
  to: number,
) {
  type Row = {
    dimensions: { datetimeHour: string };
    count: number;
    sum: { edgeRequestBytes: number; edgeResponseBytes: number; visits: number };
  };
  const days = await zoneQueries<{ series: Row[] }>(
    token,
    zoneId,
    hostname,
    from,
    to,
    `
    series: httpRequestsAdaptiveGroups(limit: 25, filter: $filter) {
      dimensions { datetimeHour } count sum { edgeRequestBytes edgeResponseBytes visits }
    }`,
  );
  const hours = new Map<
    number,
    { timestamp: number; requests: number; upload: number; download: number; visits: number }
  >();
  for (const day of days) {
    if (!Array.isArray(day.series)) throw unavailable();
    for (const row of day.series) {
      const time = timestamp(row.dimensions.datetimeHour);
      const hour = hours.get(time) ?? {
        timestamp: time,
        requests: 0,
        upload: 0,
        download: 0,
        visits: 0,
      };
      hour.requests += count(row.count);
      hour.upload += count(row.sum.edgeRequestBytes);
      hour.download += count(row.sum.edgeResponseBytes);
      hour.visits += count(row.sum.visits);
      hours.set(time, hour);
    }
  }
  return [...hours.values()].sort(byTime);
}

type Group = { dimensions: Record<string, string | number>; count: number };
function add(target: Map<string, number>, key: string, value: number) {
  target.set(key, (target.get(key) ?? 0) + count(value));
}

/** Visits are Cloudflare's external/direct referrals, not unique people.
 * No paths are requested unless the project opted into path collection. */
export async function cloudflareZoneGeo(
  token: string,
  zoneId: string,
  hostname: string,
  from: number,
  to: number,
  collectPaths: boolean,
) {
  const days = await zoneQueries<{
    countries: (Group & { sum: { visits: number } })[];
    statuses: Group[];
    paths?: Group[];
  }>(
    token,
    zoneId,
    hostname,
    from,
    to,
    `
    countries: httpRequestsAdaptiveGroups(limit: 300, filter: $filter) {
      dimensions { clientCountryName } count sum { visits }
    }
    statuses: httpRequestsAdaptiveGroups(limit: 600, filter: $filter) {
      dimensions { edgeResponseStatus } count
    }
    ${
      collectPaths
        ? `paths: httpRequestsAdaptiveGroups(limit: 100, filter: $filter, orderBy: [count_DESC]) {
      dimensions { clientRequestPath } count
    }`
        : ""
    }
  `,
  );
  const countries = new Map<string, number>(),
    statuses = new Map<string, number>(),
    paths = new Map<string, number>();
  let visits = 0,
    total = 0;
  for (const day of days) {
    if (
      !Array.isArray(day.countries) ||
      !Array.isArray(day.statuses) ||
      (collectPaths && !Array.isArray(day.paths))
    )
      throw unavailable();
    for (const row of day.countries) {
      total += count(row.count);
      visits += count(row.sum.visits);
      const country = String(row.dimensions.clientCountryName);
      if (/^[A-Z]{2}$/.test(country)) add(countries, country, row.count);
    }
    for (const row of day.statuses) {
      const status = String(row.dimensions.edgeResponseStatus);
      if (/^\d{3}$/.test(status)) add(statuses, status, row.count);
    }
    if (collectPaths)
      for (const row of day.paths!) {
        const path = String(row.dimensions.clientRequestPath).split(/[?#]/)[0].slice(0, 1024);
        if (path.startsWith("/")) add(paths, path, row.count);
      }
  }
  return {
    total,
    visits,
    countries: [...countries]
      .map(([code, count]) => ({
        code,
        count,
        pct: total ? Math.round((count / total) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.count - a.count),
    statuses: Object.fromEntries(statuses),
    topPaths: [...paths]
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20),
  };
}
