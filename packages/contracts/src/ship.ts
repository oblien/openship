import { Type, type Static } from "@sinclair/typebox";

/**
 * Ship: read-only view of services that Argo CD deploys into namespaces
 * `ship-<project>-<environment>`. Callers choose only the service, environment,
 * time window and line count; the server builds the Loki selector from those
 * validated names, after checking the caller's Authentik groups.
 */

/** DNS-1123 label: also the Ship chart's service and project naming. */
export const SHIP_NAME_PATTERN = "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$";
/** No hyphen, so `ship-<project>-<environment>` maps back to exactly one pair. */
export const SHIP_ENVIRONMENT_PATTERN = "^[a-z][a-z0-9]{0,15}$";
export const SHIP_PROD_ENVIRONMENT = "prod";
export const SHIP_LOGS_MAX_LIMIT = 5000;
export const SHIP_LOGS_DEFAULT_LIMIT = 200;
/** Loki keeps seven days; a wider window could only return the same lines. */
export const SHIP_LOGS_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const SHIP_LOGS_DEFAULT_WINDOW_MS = 60 * 60 * 1000;

export const ShipLogsQuerySchema = Type.Object({
  project: Type.String({ pattern: SHIP_NAME_PATTERN, description: "Ship project, e.g. demo" }),
  environment: Type.String({ pattern: SHIP_ENVIRONMENT_PATTERN, description: "Environment, e.g. dev or prod" }),
  service: Type.String({ pattern: SHIP_NAME_PATTERN, description: "Service name inside the project environment" }),
  since: Type.Optional(Type.String({ description: "Window ending now, e.g. 30m, 6h, 2d (default 1h, at most 7d)" })),
  start: Type.Optional(Type.String({ description: "Window start: RFC 3339 time or Unix nanoseconds" })),
  end: Type.Optional(Type.String({ description: "Window end: RFC 3339 time or Unix nanoseconds (default now)" })),
  limit: Type.Optional(Type.String({ description: `Lines to return, 1-${SHIP_LOGS_MAX_LIMIT} (default ${SHIP_LOGS_DEFAULT_LIMIT})` })),
  direction: Type.Optional(Type.Union([Type.Literal("backward"), Type.Literal("forward")], {
    description: "backward (default) returns the newest lines of the window; forward the oldest",
  })),
});
export type ShipLogsQuery = Static<typeof ShipLogsQuerySchema>;

export interface ShipLogLine {
  /** Unix nanoseconds as a decimal string (Loki's own precision). */
  ts: string;
  /** RFC 3339 rendering of `ts`, millisecond precision. */
  time: string;
  pod: string | null;
  container: string | null;
  line: string;
}

export interface ShipLogsResponse {
  project: string;
  environment: string;
  service: string;
  /** The exact LogQL selector the server ran. */
  query: string;
  start: string;
  end: string;
  /** Oldest first. */
  lines: ShipLogLine[];
  /** True when `limit` lines were returned, so older (or newer) lines may exist. */
  truncated: boolean;
}

export interface ShipAccessScope {
  project: string;
  /** "non-prod" covers every environment except prod. */
  environments: "non-prod" | "prod";
  /** The Authentik group that grants this scope. */
  group: string;
}

export interface ShipAccessResponse {
  /** The Authentik subject the Openship account is linked to. */
  subject: string;
  scopes: ShipAccessScope[];
}

/* ------------------------------------------------------------------ */
/*  Custom domains (written to ship-apps through a pull request)       */
/* ------------------------------------------------------------------ */

export const ShipServiceQuerySchema = Type.Object({
  project: Type.String({ pattern: SHIP_NAME_PATTERN, description: "Ship project, e.g. demo" }),
  environment: Type.String({ pattern: SHIP_ENVIRONMENT_PATTERN, description: "Environment, e.g. dev or prod" }),
  service: Type.String({ pattern: SHIP_NAME_PATTERN, description: "Service name inside the project environment" }),
});
export type ShipServiceQuery = Static<typeof ShipServiceQuerySchema>;

export const ShipDomainAddBodySchema = Type.Object(
  {
    ...ShipServiceQuerySchema.properties,
    host: Type.String({ minLength: 3, maxLength: 253, description: "Hostname to add, e.g. app.example.com" }),
  },
  { additionalProperties: false },
);
export type ShipDomainAddBody = Static<typeof ShipDomainAddBodySchema>;

export interface ShipDomainsResponse {
  project: string;
  environment: string;
  service: string;
  /** values.yaml in ship-apps that holds `domain.hosts`. */
  file: string;
  /** Branch Argo CD syncs from; the hosts are read from its current head. */
  branch: string;
  /** Custom hosts. The default `<service>-<project>.<base>` host is not listed. */
  hosts: string[];
}

export interface ShipDomainAddResponse extends ShipDomainsResponse {
  host: string;
  /** Branch of the change, `openship/changes/<requestId>`. */
  changeBranch: string;
  commitSha: string;
  /** Draft pull request; it takes effect after review, merge and the Argo CD sync. */
  pullRequestUrl: string | null;
}
