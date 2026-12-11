/**
 * Ship authorization and query construction. Pure functions only.
 *
 * Authority comes from Authentik group names, read live for every request:
 *   ship-<project>       → every environment of <project> except prod
 *   ship-<project>-prod  → the prod environment of <project>
 * The `ship-` group prefix is reserved for these grants. Only direct
 * membership counts; inherited (parent) groups do not grant anything.
 *
 * The caller names a project, environment and service. Each must match a
 * strict pattern, so the server-built selector can only ever address the
 * namespace `ship-<project>-<environment>` that was authorized.
 */
import {
  SHIP_ENVIRONMENT_PATTERN,
  SHIP_LOGS_DEFAULT_LIMIT,
  SHIP_LOGS_DEFAULT_WINDOW_MS,
  SHIP_LOGS_MAX_LIMIT,
  SHIP_LOGS_MAX_WINDOW_MS,
  SHIP_NAME_PATTERN,
  SHIP_PROD_ENVIRONMENT,
  type ShipAccessScope,
} from "@repo/contracts";
import { ValidationError } from "@repo/core";

const NAME = new RegExp(SHIP_NAME_PATTERN);
const ENVIRONMENT = new RegExp(SHIP_ENVIRONMENT_PATTERN);
const PROD_SUFFIX = `-${SHIP_PROD_ENVIRONMENT}`;
const NAMESPACE_MAX = 63;

/** A project named `x-prod` would make group `ship-x-prod` ambiguous. */
export function isShipProject(value: string): boolean {
  return NAME.test(value) && !value.endsWith(PROD_SUFFIX);
}

export function isShipEnvironment(value: string): boolean {
  return ENVIRONMENT.test(value);
}

export function isShipService(value: string): boolean {
  return NAME.test(value);
}

export function shipNamespace(project: string, environment: string): string {
  if (!isShipProject(project)) throw new ValidationError(`Invalid Ship project "${project}"`);
  if (!isShipEnvironment(environment)) throw new ValidationError(`Invalid Ship environment "${environment}"`);
  const namespace = `ship-${project}-${environment}`;
  if (namespace.length > NAMESPACE_MAX)
    throw new ValidationError(`Ship namespace ${namespace} is longer than ${NAMESPACE_MAX} characters`);
  return namespace;
}

/**
 * The only LogQL this API runs. Every value is re-validated here so no caller
 * of this function can widen the selector, and none of the allowed characters
 * needs escaping inside a LogQL string.
 */
export function shipLogSelector(project: string, environment: string, service: string): string {
  const namespace = shipNamespace(project, environment);
  if (!isShipService(service)) throw new ValidationError(`Invalid Ship service "${service}"`);
  return `{namespace="${namespace}", app="${service}"}`;
}

export function shipScopesFromGroups(groups: readonly string[]): ShipAccessScope[] {
  const scopes = new Map<string, ShipAccessScope>();
  for (const group of groups) {
    if (!group.startsWith("ship-")) continue;
    const rest = group.slice("ship-".length);
    const prod = rest.endsWith(PROD_SUFFIX);
    const project = prod ? rest.slice(0, -PROD_SUFFIX.length) : rest;
    if (!isShipProject(project)) continue;
    const environments = prod ? "prod" : "non-prod";
    scopes.set(`${project}\u0000${environments}`, { project, environments, group });
  }
  return [...scopes.values()].sort((a, b) =>
    a.project.localeCompare(b.project) || a.environments.localeCompare(b.environments));
}

export function shipHasScope(scopes: readonly ShipAccessScope[], project: string, environment: string): boolean {
  const needed = environment === SHIP_PROD_ENVIRONMENT ? "prod" : "non-prod";
  return scopes.some((scope) => scope.project === project && scope.environments === needed);
}

/** The group a caller needs, for error messages. */
export function shipGroupFor(project: string, environment: string): string {
  return environment === SHIP_PROD_ENVIRONMENT ? `ship-${project}${PROD_SUFFIX}` : `ship-${project}`;
}

/* ------------------------------------------------------------------ */
/*  Query parameters                                                   */
/* ------------------------------------------------------------------ */

export interface ShipLogsRequest {
  project: string;
  environment: string;
  service: string;
  startNs: bigint;
  endNs: bigint;
  limit: number;
  direction: "backward" | "forward";
}

const NS_PER_MS = 1_000_000n;
const DURATION = /^(\d{1,6})(s|m|h|d)$/;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const UNIX_NANOS = /^\d{1,19}$/;
// RFC 3339 with an explicit offset; Date.parse alone also accepts local-time forms.
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export function parseShipDuration(value: string): number {
  const match = DURATION.exec(value.trim());
  if (!match) throw new ValidationError(`Invalid duration "${value}": use a number with s, m, h or d (e.g. 30m, 6h, 2d)`);
  const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  if (ms <= 0) throw new ValidationError("Duration must be positive");
  return ms;
}

/** RFC 3339 (nanosecond fractions kept) or Unix nanoseconds. */
export function parseShipTime(value: string, field: string): bigint {
  const raw = value.trim();
  if (UNIX_NANOS.test(raw)) return BigInt(raw);
  if (RFC3339.test(raw)) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      const fraction = /\.(\d{1,9})/.exec(raw)?.[1] ?? "";
      // Date.parse keeps milliseconds; add back the sub-millisecond digits.
      const subMs = fraction.length > 3 ? BigInt(fraction.slice(3).padEnd(6, "0")) : 0n;
      return BigInt(ms) * NS_PER_MS + subMs;
    }
  }
  throw new ValidationError(`Invalid ${field} "${value}": use an RFC 3339 time with a zone or Unix nanoseconds`);
}

function one(query: Record<string, string | undefined>, key: string): string | undefined {
  const value = query[key];
  return value === undefined || value === "" ? undefined : value;
}

export interface ShipServiceTarget {
  project: string;
  environment: string;
  service: string;
}

/** project / environment / service from a query or body, validated like the Loki selector. */
export function parseShipServiceTarget(input: Record<string, unknown>): ShipServiceTarget {
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const project = text("project");
  const environment = text("environment");
  const service = text("service");
  if (!isShipProject(project)) throw new ValidationError(`Invalid or missing project "${project}"`);
  if (!isShipEnvironment(environment)) throw new ValidationError(`Invalid or missing environment "${environment}"`);
  if (!isShipService(service)) throw new ValidationError(`Invalid or missing service "${service}"`);
  shipNamespace(project, environment);
  return { project, environment, service };
}

export function parseShipLogsRequest(
  query: Record<string, string | undefined>,
  nowMs: number = Date.now(),
): ShipLogsRequest {
  const { project, environment, service } = parseShipServiceTarget(query);

  const since = one(query, "since");
  const startRaw = one(query, "start");
  if (since !== undefined && startRaw !== undefined) throw new ValidationError("Use either since or start, not both");
  const endNs = one(query, "end") !== undefined ? parseShipTime(query.end!, "end") : BigInt(nowMs) * NS_PER_MS;
  const startNs = startRaw !== undefined
    ? parseShipTime(startRaw, "start")
    : endNs - BigInt(since !== undefined ? parseShipDuration(since) : SHIP_LOGS_DEFAULT_WINDOW_MS) * NS_PER_MS;
  if (startNs >= endNs) throw new ValidationError("The time window is empty: start must be before end");
  if (endNs - startNs > BigInt(SHIP_LOGS_MAX_WINDOW_MS) * NS_PER_MS)
    throw new ValidationError("The time window is longer than 7 days, the log retention");

  const limitRaw = one(query, "limit");
  const limit = limitRaw === undefined ? SHIP_LOGS_DEFAULT_LIMIT : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > SHIP_LOGS_MAX_LIMIT)
    throw new ValidationError(`limit must be an integer from 1 to ${SHIP_LOGS_MAX_LIMIT}`);

  const directionRaw = one(query, "direction") ?? "backward";
  if (directionRaw !== "backward" && directionRaw !== "forward")
    throw new ValidationError("direction must be backward or forward");

  return { project, environment, service, startNs, endNs, limit, direction: directionRaw };
}

export function nanosToIso(ns: bigint): string {
  return new Date(Number(ns / NS_PER_MS)).toISOString();
}
