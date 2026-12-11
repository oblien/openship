/**
 * Ship API: service logs from Loki (read) and custom domains through ship-apps
 * pull requests (write request), both authorized by Authentik groups.
 *
 * Per request: Openship authenticates the caller (session or full-access
 * PAT) → the caller's linked Authentik account is looked up in the Authentik
 * directory (active, current groups) → the requested project/environment must
 * be covered by a ship-<project>[-prod] group. Logs: the server builds the Loki
 * selector itself. Domains: the server edits the service's values.yaml and
 * opens a draft pull request with the caller's own GitHub credentials; ship-check
 * and review stay the authority for merging. No Kubernetes credential is used.
 */
import type { Context } from "hono";
import { randomUUID } from "node:crypto";
import { AppError, ForbiddenError } from "@repo/core";
import type {
  ShipAccessResponse,
  ShipAccessScope,
  ShipDomainAddResponse,
  ShipDomainsResponse,
  ShipLogsResponse,
} from "@repo/contracts";
import { env } from "@repo/platform/engine/config/env";
import { repos } from "@repo/db";
import { getRequestContext, type RequestContext } from "../../lib/request-context";
import { applyOperationContext, operationContext } from "../../lib/operation-context";
import { audit, auditContextFrom } from "../../lib/audit";
import { createAuthentikDirectory, type ShipDirectory } from "./ship-directory";
import { queryLokiRange } from "./ship-loki";
import { publishShipChange, readShipFile, shipValuesPath, type ShipAppsLocation } from "./ship-apps";
import { addShipHost, parseShipHost, shipHostsFromValues } from "./ship-domain";
import {
  nanosToIso,
  parseShipLogsRequest,
  parseShipServiceTarget,
  shipHasScope,
  shipGroupFor,
  shipLogSelector,
  shipScopesFromGroups,
  type ShipServiceTarget,
} from "./ship-scope";

interface ShipIdentityConfig {
  issuer: string;
  directory: ShipDirectory;
}

let cachedDirectory: { key: string; directory: ShipDirectory } | undefined;

const notConfigured = (message: string) => new AppError(message, 503, "SHIP_NOT_CONFIGURED");

function httpUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw notConfigured(`${name} is not a valid URL`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw notConfigured(`${name} must be an http(s) URL without credentials or query`);
  return url.href.replace(/\/+$/, "");
}

/** Authentik directory access; every Ship route needs it. */
function shipIdentityConfig(): ShipIdentityConfig {
  const token = env.SHIP_AUTHENTIK_TOKEN?.trim();
  const issuer = env.OIDC_ISSUER?.trim();
  if (!token || !issuer)
    throw notConfigured("Ship is not configured on this instance (SHIP_AUTHENTIK_TOKEN and OIDC_ISSUER are required)");
  const authentikUrl = httpUrl(env.SHIP_AUTHENTIK_URL?.trim() || new URL(issuer).origin, "SHIP_AUTHENTIK_URL");
  const key = `${authentikUrl}\u0000${token}`;
  if (cachedDirectory?.key !== key)
    cachedDirectory = { key, directory: createAuthentikDirectory({ baseUrl: authentikUrl, token }) };
  return { issuer, directory: cachedDirectory.directory };
}

function shipLokiUrl(): string {
  const lokiUrl = env.SHIP_LOKI_URL?.trim();
  if (!lokiUrl) throw notConfigured("Ship logs are not configured on this instance (SHIP_LOKI_URL is required)");
  return httpUrl(lokiUrl, "SHIP_LOKI_URL");
}

function shipAppsLocation(): ShipAppsLocation {
  const [owner, repo, ...rest] = (env.SHIP_APPS_REPO?.trim() ?? "").split("/");
  if (!owner || !repo || rest.length || !/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo))
    throw notConfigured("Ship changes are not configured on this instance (SHIP_APPS_REPO=owner/repo is required)");
  const branch = env.SHIP_APPS_BRANCH?.trim() || "main";
  const path = (env.SHIP_APPS_PATH?.trim() || "apps").replace(/^\/+|\/+$/g, "");
  if (!path || path.split("/").some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === ".."))
    throw notConfigured("SHIP_APPS_PATH must be a relative directory such as apps or ship/apps");
  return { owner, repo, branch, path };
}

/** The caller's Authentik subject and current Ship scopes, or a 403 explaining why not. */
async function resolveShipAccess(
  ctx: RequestContext,
  config: ShipIdentityConfig,
): Promise<{ subject: string; scopes: ShipAccessScope[] }> {
  // A scoped token narrows what it can do; it never carries Ship authority.
  if (ctx.role === "restricted")
    throw new AppError("Scoped tokens cannot use Ship. Use a full-access token.", 403, "SHIP_FORBIDDEN");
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

/**
 * Authentik check for one project/environment. Denials are audited as
 * `<event>.denied` with the reason, then rethrown.
 */
async function requireShipScope(
  c: Context,
  target: ShipServiceTarget,
  event: string,
  detail: Record<string, unknown>,
): Promise<{ subject: string; orgId: string }> {
  const ctx = getRequestContext(c);
  const orgId = (c.get("scopedOrganizationId") as string | undefined) ?? ctx.organizationId;
  const resourceId = `${target.project}/${target.environment}/${target.service}`;
  const denied = (reason: string) =>
    audit.record(auditContextFrom(c, orgId, ctx.userId), {
      eventType: `${event}.denied`,
      resourceType: "ship_service",
      resourceId,
      after: { ...target, ...detail, reason },
    });
  let access: { subject: string; scopes: ShipAccessScope[] };
  try {
    access = await resolveShipAccess(ctx, shipIdentityConfig());
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 403) await denied(error.code ?? "forbidden");
    throw error;
  }
  if (!shipHasScope(access.scopes, target.project, target.environment)) {
    await denied("no-group");
    throw new ForbiddenError(
      `No Ship access to ${target.project}/${target.environment}: requires Authentik group ${shipGroupFor(target.project, target.environment)}.`,
    );
  }
  return { subject: access.subject, orgId };
}

export async function access(c: Context) {
  const ctx = getRequestContext(c);
  const { subject, scopes } = await resolveShipAccess(ctx, shipIdentityConfig());
  // Reading one's own grants is not an audited data access.
  c.set("operationAuditRecorded", true);
  return c.json({ subject, scopes } satisfies ShipAccessResponse);
}

export async function logs(c: Context) {
  const ctx = getRequestContext(c);
  const lokiUrl = shipLokiUrl();
  const request = parseShipLogsRequest(c.req.query());
  const window = {
    start: nanosToIso(request.startNs),
    end: nanosToIso(request.endNs),
    limit: request.limit,
    direction: request.direction,
  };
  const target = { project: request.project, environment: request.environment, service: request.service };
  const { orgId } = await requireShipScope(c, target, "ship.logs", window);

  const query = shipLogSelector(request.project, request.environment, request.service);
  const lines = await queryLokiRange({
    baseUrl: lokiUrl,
    query,
    startNs: request.startNs,
    endNs: request.endNs,
    limit: request.limit,
    direction: request.direction,
  });
  audit.recordAsync(auditContextFrom(c, orgId, ctx.userId), {
    eventType: "ship.logs.read",
    resourceType: "ship_service",
    resourceId: `${request.project}/${request.environment}/${request.service}`,
    after: { project: request.project, environment: request.environment, service: request.service, ...window, lines: lines.length },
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

/** GET /api/ship/domains — custom hosts on the head of the ship-apps branch. */
export async function domains(c: Context) {
  const location = shipAppsLocation();
  const target = parseShipServiceTarget(c.req.query());
  await requireShipScope(c, target, "ship.domain", {});
  const file = shipValuesPath(location, target.project, target.environment, target.service);
  const { content, context } = await readShipFile(operationContext(c), location, file);
  applyOperationContext(c, context);
  return c.json({ ...target, file, branch: location.branch, hosts: shipHostsFromValues(content) } satisfies ShipDomainsResponse);
}

/** POST /api/ship/domains — open a draft pull request adding one host to domain.hosts. */
export async function addDomain(c: Context) {
  const ctx = getRequestContext(c);
  const location = shipAppsLocation();
  const body = (await c.req.json()) as Record<string, unknown>;
  const target = parseShipServiceTarget(body);
  const host = parseShipHost(typeof body.host === "string" ? body.host : undefined);
  const { subject, orgId } = await requireShipScope(c, target, "ship.domain", { host });

  const file = shipValuesPath(location, target.project, target.environment, target.service);
  const opCtx = operationContext(c);
  const { baseSha, content } = await readShipFile(opCtx, location, file);
  const edit = addShipHost(content, host);
  if (!edit.changed)
    throw new AppError(
      `${host} is already configured for ${target.project}/${target.environment}/${target.service} on ${location.branch}`,
      409,
      "SHIP_DOMAIN_EXISTS",
    );
  const published = await publishShipChange(opCtx, location, {
    requestId: `ship-domain-${randomUUID().replaceAll("-", "")}`,
    baseSha,
    title: `ship domain add ${target.service} ${host}`,
    description: [
      `Adds \`${host}\` to \`domain.hosts\` of \`${target.project}/${target.environment}/${target.service}\`.`,
      "",
      `Requested with \`openship ship domain add\` by ${ctx.user.email} (Authentik subject \`${subject.slice(0, 12)}…\`). ` +
        "Opened with the requester's own GitHub credentials. After merge, Argo CD renders the host into the service's Ingress.",
      "",
      "ship-check must still verify the host's format, ownership and uniqueness across services.",
    ].join("\n"),
    file,
    content: edit.content,
  });
  applyOperationContext(c, published.context);
  audit.recordAsync(auditContextFrom(c, orgId, ctx.userId), {
    eventType: "ship.domain.requested",
    resourceType: "ship_service",
    resourceId: `${target.project}/${target.environment}/${target.service}`,
    after: { ...target, host, pullRequestUrl: published.data.pullRequestUrl, branch: published.data.branch },
  });
  return c.json(
    {
      ...target,
      file,
      branch: location.branch,
      hosts: edit.hosts,
      host,
      changeBranch: published.data.branch,
      commitSha: published.data.commitSha,
      pullRequestUrl: published.data.pullRequestUrl,
    } satisfies ShipDomainAddResponse,
    201,
  );
}
