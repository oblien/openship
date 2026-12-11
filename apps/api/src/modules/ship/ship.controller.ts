/**
 * Ship read API: service logs from Loki, authorized by Authentik groups.
 *
 * Per request: Openship authenticates the caller (session or full-access
 * PAT) → the caller's linked Authentik account is looked up in the Authentik
 * directory (active, current groups) → the requested project/environment must
 * be covered by a ship-<project>[-prod] group → the server builds the Loki
 * selector itself. No Kubernetes credential is involved anywhere.
 */
import type { Context } from "hono";
import { AppError, ForbiddenError } from "@repo/core";
import type { ShipAccessResponse, ShipAccessScope, ShipLogsResponse } from "@repo/contracts";
import { env } from "@repo/platform/engine/config/env";
import { repos } from "@repo/db";
import { getRequestContext, type RequestContext } from "../../lib/request-context";
import { audit, auditContextFrom } from "../../lib/audit";
import { createAuthentikDirectory, type ShipDirectory } from "./ship-directory";
import { queryLokiRange } from "./ship-loki";
import {
  nanosToIso,
  parseShipLogsRequest,
  shipCanRead,
  shipGroupFor,
  shipLogSelector,
  shipScopesFromGroups,
} from "./ship-scope";

interface ShipConfig {
  lokiUrl: string;
  issuer: string;
  directory: ShipDirectory;
}

let cachedDirectory: { key: string; directory: ShipDirectory } | undefined;

function httpUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(`${name} is not a valid URL`, 503, "SHIP_NOT_CONFIGURED");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new AppError(`${name} must be an http(s) URL without credentials or query`, 503, "SHIP_NOT_CONFIGURED");
  return url.href.replace(/\/+$/, "");
}

function shipConfig(): ShipConfig {
  const lokiUrl = env.SHIP_LOKI_URL?.trim();
  const token = env.SHIP_AUTHENTIK_TOKEN?.trim();
  const issuer = env.OIDC_ISSUER?.trim();
  if (!lokiUrl || !token || !issuer)
    throw new AppError(
      "Ship logs are not configured on this instance (SHIP_LOKI_URL, SHIP_AUTHENTIK_TOKEN and OIDC_ISSUER are required)",
      503,
      "SHIP_NOT_CONFIGURED",
    );
  const authentikUrl = httpUrl(env.SHIP_AUTHENTIK_URL?.trim() || new URL(issuer).origin, "SHIP_AUTHENTIK_URL");
  const key = `${authentikUrl}\u0000${token}`;
  if (cachedDirectory?.key !== key)
    cachedDirectory = { key, directory: createAuthentikDirectory({ baseUrl: authentikUrl, token }) };
  return { lokiUrl: httpUrl(lokiUrl, "SHIP_LOKI_URL"), issuer, directory: cachedDirectory.directory };
}

/** The caller's Authentik subject and current Ship scopes, or a 403 explaining why not. */
async function resolveShipAccess(
  ctx: RequestContext,
  config: ShipConfig,
): Promise<{ subject: string; scopes: ShipAccessScope[] }> {
  // A scoped token narrows what it can do; it never carries Ship authority.
  if (ctx.role === "restricted")
    throw new AppError("Scoped tokens cannot read Ship logs. Use a full-access token.", 403, "SHIP_FORBIDDEN");
  const account = await repos.account.findByProvider(ctx.userId, "oidc");
  let identity: unknown;
  try {
    identity = account ? JSON.parse(account.accountId) : null;
  } catch {
    identity = null;
  }
  const [issuer, subject] = Array.isArray(identity) ? identity : [];
  if (typeof issuer !== "string" || typeof subject !== "string" || !subject)
    throw new AppError(
      "This Openship account is not linked to Authentik. Sign in to Openship with Authentik once, then retry.",
      403,
      "SHIP_NOT_LINKED",
    );
  if (issuer !== config.issuer)
    throw new AppError("This account is linked to a different identity provider than Ship uses.", 403, "SHIP_NOT_LINKED");
  const user = await config.directory.lookup(ctx.user.email, subject);
  if (!user)
    throw new AppError(
      "The linked Authentik user was not found (deleted, or its email no longer matches this account).",
      403,
      "SHIP_NOT_LINKED",
    );
  if (!user.active) throw new AppError("The linked Authentik user is deactivated.", 403, "SHIP_FORBIDDEN");
  return { subject, scopes: shipScopesFromGroups(user.groups) };
}

export async function access(c: Context) {
  const ctx = getRequestContext(c);
  const { subject, scopes } = await resolveShipAccess(ctx, shipConfig());
  // Reading one's own grants is not an audited data access.
  c.set("operationAuditRecorded", true);
  return c.json({ subject, scopes } satisfies ShipAccessResponse);
}

export async function logs(c: Context) {
  const ctx = getRequestContext(c);
  const config = shipConfig();
  const request = parseShipLogsRequest(c.req.query());
  const target = `${request.project}/${request.environment}/${request.service}`;
  const window = {
    project: request.project,
    environment: request.environment,
    service: request.service,
    start: nanosToIso(request.startNs),
    end: nanosToIso(request.endNs),
    limit: request.limit,
    direction: request.direction,
  };
  const orgId = (c.get("scopedOrganizationId") as string | undefined) ?? ctx.organizationId;
  const auditDenied = (reason: string) =>
    audit.record(auditContextFrom(c, orgId, ctx.userId), {
      eventType: "ship.logs.denied",
      resourceType: "ship_service",
      resourceId: target,
      after: { ...window, reason },
    });

  let scopes: ShipAccessScope[];
  try {
    ({ scopes } = await resolveShipAccess(ctx, config));
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 403) await auditDenied(error.code ?? "forbidden");
    throw error;
  }
  if (!shipCanRead(scopes, request.project, request.environment)) {
    await auditDenied("no-group");
    throw new ForbiddenError(
      `No Ship access to ${request.project}/${request.environment}: requires Authentik group ${shipGroupFor(request.project, request.environment)}.`,
    );
  }

  const query = shipLogSelector(request.project, request.environment, request.service);
  const lines = await queryLokiRange({
    baseUrl: config.lokiUrl,
    query,
    startNs: request.startNs,
    endNs: request.endNs,
    limit: request.limit,
    direction: request.direction,
  });
  audit.recordAsync(auditContextFrom(c, orgId, ctx.userId), {
    eventType: "ship.logs.read",
    resourceType: "ship_service",
    resourceId: target,
    after: { ...window, lines: lines.length },
  });
  c.set("operationAuditRecorded", true);
  return c.json({
    project: request.project,
    environment: request.environment,
    service: request.service,
    query,
    start: window.start,
    end: window.end,
    lines,
    truncated: lines.length >= request.limit,
  } satisfies ShipLogsResponse);
}
