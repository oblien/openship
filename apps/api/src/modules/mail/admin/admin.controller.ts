/**
 * HTTP handlers for the mail admin panel.
 *
 * Thin layer over the service files in this folder - validates input,
 * extracts path / query params, calls the service, maps known errors to
 * 4xx responses. No business logic lives here.
 *
 * All routes are mounted under `/api/mail/admin/:serverId/…` in
 * `../mail.routes.ts` behind `localOnly` + `authMiddleware`.
 */

import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import type { Context } from "hono";
import { env } from "@repo/platform/engine/config/index";
import { repos } from "@repo/db";
import { getRequestContext, type RequestContext } from "../../../lib/request-context";
import { permission, checkPermissionOnResource } from "../../../lib/permission";
import { MailRequestSchemas, parseInput } from "@repo/contracts";
import { param, isServerInOrg, assertNotCloud } from "../../../lib/controller-helpers";
import {
  countDomainDependents,
  createDomain,
  deleteDomain,
  DomainExistsError,
  DomainHasDependentsError,
  DomainNotFoundError,
  getDomain,
  listDomains,
  updateDomain,
  validateDomain,
} from "@repo/platform/engine/modules/mail/admin/domains.service";
import {
  createMailbox,
  hardDeleteMailbox,
  getMailbox,
  listMailboxes,
  MailboxExistsError,
  MailboxNotFoundError,
  PlatformMailboxProtectedError,
  softDeleteMailbox,
  updateMailbox,
} from "@repo/platform/engine/modules/mail/admin/mailboxes.service";
import {
  ensureOpenshipPlatformMailbox,
  PlatformMailboxError,
} from "@repo/platform/engine/modules/mail/admin/platform-mailbox.service";
import {
  createAlias,
  deleteAlias,
  listAliases,
  updateAliasActive,
  AliasConflictsWithMailboxError,
  AliasExistsError,
  AliasNotFoundError,
} from "./aliases.service";
import { getMailServerStats } from "./stats.service";
import { workerTenant } from "../account-path";
import { scanDns } from "./dns-scan.service";
import { sendTestEmail, TestEmailError } from "./test-email.service";
import { AppError, isRelayProviderId, safeErrorMessage } from "@repo/core";
import { handleApiError, requestTag } from "../../../middleware/error-handler";
import {
  banFail2banIp,
  getComponentLogs,
  getFail2banStatus,
  restartAllComponents,
  runComponentAction,
  unbanFail2banIp,
  UnknownComponentError,
  type ComponentAction,
} from "./components.service";
import {
  acknowledgeDomainDns,
  getDomainDnsState,
  listPendingDomainDns,
} from "@repo/platform/engine/modules/mail/admin/domain-dns.service";
import {
  applyMailDomainDns,
  planMailDomainDns,
} from "./domain-dns-provider.service";
import {
  configureOutboundRelay,
  disableOutboundRelay,
  getOutboundRelay,
  type ConfigureRelayInput,
} from "@repo/platform/engine/modules/mail/admin/outbound-relay.service";
import { sshManager } from "@repo/platform/engine/lib/ssh-manager";
import { decrypt } from "@repo/platform/engine/lib/encryption";
import { readState } from "@repo/platform/engine/modules/mail/mail-state";
import { invalidatePlatformTransport } from "@repo/platform/engine/lib/mail";
import { createProvisionLock } from "@repo/platform/engine/lib/provision-lock";
import { linkedMailRequest } from "../account-target";
import { smtpInstallationId } from "../../managed-mail/linked-smtp";

/**
 * Org-scoped guard: confirms the path's :serverId belongs to the caller's
 * active organization. Returns true on success; returns false on failure
 * — handlers wrap false into a 404. Both unknown and out-of-org server
 * ids 404 indistinguishably to prevent cross-tenant existence leaks.
 *
 * Every admin handler (domains, mailboxes, components, dns, stats, etc.)
 * must call this — they all reach the iRedMail psql/SSH layer via the
 * named serverId, so an unguarded handler is a full mail-admin takeover.
 */
// ─── Domains ─────────────────────────────────────────────────────────────────

export async function listDomainsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    const rows = await listDomains(serverId, workerTenant(c));
    return c.json({ domains: rows });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function getDomainHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  try {
    const row = await getDomain(serverId, domain, workerTenant(c));
    if (!row) return c.json({ error: "Domain not found" }, 404);
    return c.json({ domain: row });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function createDomainHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const body = await c.req.json();
  const namespace = workerTenant(c);
  try {
    const { row, dnsWarning } = await createDomain(serverId, {
      createPostmaster: body.createPostmaster !== false,
      domain: String(body.domain ?? ""),
      description: body.description ? String(body.description) : undefined,
      maxMailboxes: body.maxMailboxes != null ? Number(body.maxMailboxes) : undefined,
      maxAliases: body.maxAliases != null ? Number(body.maxAliases) : undefined,
      defaultQuotaMB: body.defaultQuotaMB != null ? Number(body.defaultQuotaMB) : undefined,
    }, namespace);
    const warning = namespace && dnsWarning
      ? "The domain was added, but the mail server could not finish DNS setup."
      : dnsWarning;
    return c.json({ domain: row, dnsWarning: warning }, 201);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof DomainExistsError) {
      return c.json({ error: err.message }, 409);
    }
    return errorJson(c, err);
  }
}

export async function updateDomainHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  const body = await c.req.json();
  try {
    const row = await updateDomain(serverId, domain, {
      description: body.description != null ? String(body.description) : undefined,
      maxMailboxes: body.maxMailboxes != null ? Number(body.maxMailboxes) : undefined,
      maxAliases: body.maxAliases != null ? Number(body.maxAliases) : undefined,
      defaultQuotaMB: body.defaultQuotaMB != null ? Number(body.defaultQuotaMB) : undefined,
      active: body.active != null ? Boolean(body.active) : undefined,
    }, workerTenant(c));
    return c.json({ domain: row });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof DomainNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return errorJson(c, err);
  }
}

export async function deleteDomainHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  const cascade = c.req.query("cascade") === "true";
  try {
    await deleteDomain(serverId, domain, { cascade, namespace: workerTenant(c) });
    return c.json({ ok: true });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof DomainHasDependentsError) {
      return c.json(
        { error: err.message, dependents: err.dependents },
        409,
      );
    }
    return errorJson(c, err);
  }
}

// ─── Per-domain DNS (additional domains) ─────────────────────────────────────

/**
 * GET the DNS state for one domain. Returns 404 when no DNS records have
 * been generated for it (which is the case for the primary install
 * domain - its records live under /mail/status as the install-time
 * `dnsRecords`, not here).
 */
export async function getDomainDnsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  try {
    const state = await getDomainDnsState(serverId, domain.toLowerCase());
    if (!state) {
      return c.json({ error: "No DNS state for this domain" }, 404);
    }
    return c.json({ domain: domain.toLowerCase(), records: state.records, createdAt: state.createdAt, acknowledgedAt: state.acknowledgedAt });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

/**
 * POST acknowledgement: operator confirmed they published the records.
 * Flips `acknowledgedAt` to now; the Domains tab stops rendering the
 * banner for this domain on the next reload.
 */
export async function acknowledgeDomainDnsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  try {
    await acknowledgeDomainDns(serverId, domain.toLowerCase());
    return c.json({ ok: true });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

/**
 * GET every additional domain whose DNS publication is still pending
 * (acknowledgedAt == null). Lets the Domains tab render a stack of
 * banners in one round-trip instead of per-row.
 */
export async function pendingDomainDnsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    const tenant = workerTenant(c);
    const owned = tenant ? new Set((await listDomains(serverId, tenant)).map(row => row.domain)) : null;
    const pending = (await listPendingDomainDns(serverId)).filter(row => !owned || owned.has(row.domain));
    // Flatten { domain, state } → { domain, ...state } so the shape matches
    // the dashboard's `AdditionalDomainDnsState` type.
    return c.json({
      pending: pending.map(({ domain, state }) => ({ domain, records: state.records, createdAt: state.createdAt, acknowledgedAt: state.acknowledgedAt })),
    });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

/**
 * GET a dry-run of auto-configuring this mail domain's DNS through a connected
 * provider (Settings→DNS). Reads only — powers the on-demand button's preview.
 */
export async function planDomainDnsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  try {
    const plan = await planMailDomainDns(ctx.organizationId, serverId, domain.toLowerCase());
    return c.json({ data: plan });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

/**
 * POST auto-configure: write this domain's records through the connected
 * provider on operator press, then clear the manual banner on full success.
 */
export async function applyDomainDnsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  try {
    const result = await applyMailDomainDns(ctx.organizationId, serverId, domain.toLowerCase());
    return c.json({ data: result });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

// ─── Outbound relay (split delivery: self-host inbox + SES/SMTP send) ─────────

/** GET the current outbound relay config (masked — never returns the password). */
export async function getOutboundRelayHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    const relay = await sshManager.withExecutor(serverId, (exec) => getOutboundRelay(exec));
    return c.json({ relay });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

/**
 * Enable / update the outbound relay. Mutates Postfix on the mail server, so
 * it's gated at "admin". A blank password on update keeps the stored one
 * (mirrors the instance-SMTP "leave blank to keep" convention).
 */
export async function putOutboundRelayHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  return createProvisionLock("managed-mail:delivery:" + serverId).run(() => saveOutboundRelay(c, serverId));
}

async function saveOutboundRelay(c: Context, serverId: string) {
  const body = await c.req.json();
  // Unknown ids become `custom`, which requires an explicit host — so a bad id
  // fails validation loudly instead of quietly relaying somewhere unintended.
  const provider = isRelayProviderId(body.provider) ? body.provider : "custom";

  // Resolve the effective plaintext password: use the submitted one, else fall
  // back to the stored (encrypted) one so "change region only" doesn't require
  // re-typing the SMTP password.
  let password = typeof body.password === "string" ? body.password : "";
  const existing = await sshManager.withExecutor(serverId, exec => readState(exec));
  if (existing?.outboundRelay?.linkedInstallation)
    throw new AppError("Disable the OpenShip SMTP relay before replacing its routing settings.", 409);
  if (!password) {
    try {
      const enc = existing?.outboundRelay?.passwordEncrypted;
      if (enc) password = decrypt(enc);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "api/modules/mail/admin/admin.controller");
      /* fall through to the required-password error below */
    }
    if (!password) {
      return c.json({ error: "Relay password is required." }, 400);
    }
  }

  // Parse a list of {name,value} DKIM CNAME pairs from untrusted JSON.
  const parseDkim = (v: unknown): { name: string; value: string }[] | undefined =>
    Array.isArray(v)
      ? (v as unknown[])
          .filter((r): r is { name: string; value: string } =>
            !!r && typeof r === "object" && typeof (r as { name?: unknown }).name === "string" && typeof (r as { value?: unknown }).value === "string")
          .map((r) => ({ name: r.name, value: r.value }))
      : undefined;

  /** Untrusted string[] → trimmed, de-duplicated, empties dropped. */
  const parseList = (v: unknown): string[] | undefined =>
    Array.isArray(v)
      ? [...new Set((v as unknown[]).filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))]
      : undefined;

  // Per-additional-domain provider identities: { "y.com": { mailFromDomain?, sesDkim? } }.
  let identities: ConfigureRelayInput["identities"];
  if (body.identities && typeof body.identities === "object" && !Array.isArray(body.identities)) {
    identities = {};
    for (const [dom, raw] of Object.entries(body.identities as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as { mailFromDomain?: unknown; sesDkim?: unknown };
      identities[dom] = {
        mailFromDomain: typeof r.mailFromDomain === "string" && r.mailFromDomain ? r.mailFromDomain : undefined,
        sesDkim: parseDkim(r.sesDkim),
      };
    }
  }

  const input: ConfigureRelayInput = {
    provider,
    credentialId: typeof body.credentialId === "string" ? body.credentialId : undefined,
    scope: body.scope === "selected" ? "selected" : "all",
    domains: parseList(body.domains),
    addresses: parseList(body.addresses),
    region: typeof body.region === "string" ? body.region : undefined,
    host: typeof body.host === "string" ? body.host : undefined,
    port: Number(body.port),
    username: typeof body.username === "string" ? body.username : "",
    password,
    spfInclude: typeof body.spfInclude === "string" && body.spfInclude ? body.spfInclude : undefined,
    mailFromDomain: typeof body.mailFromDomain === "string" && body.mailFromDomain ? body.mailFromDomain : undefined,
    sesDkim: parseDkim(body.sesDkim),
    identities,
  };

  try {
    await sshManager.withExecutor(serverId, (exec) => configureOutboundRelay(exec, input));
    const relay = await sshManager.withExecutor(serverId, (exec) => getOutboundRelay(exec));
    return c.json({ relay });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

/** Disable the outbound relay — revert Postfix to direct-to-MX. */
export async function deleteOutboundRelayHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    return await createProvisionLock("managed-mail:delivery:" + serverId).run(async () => {
      const previous = await sshManager.withExecutor(serverId, async exec => {
        const relay = await getOutboundRelay(exec);
        await disableOutboundRelay(exec);
        return relay;
      });
      if (previous?.linkedInstallation && previous.credentialId) {
        try {
          const cloud = await linkedMailRequest(ctx);
          if (previous.linkedInstallation !== smtpInstallationId(ctx.organizationId, serverId, cloud.identity))
            return c.json({ ok: true, cloudKeyRetained: true });
          await cloud("/sending/keys/" + encodeURIComponent(previous.credentialId), { method: "DELETE" });
        } catch (error) {
          if (!(error instanceof AppError && error.statusCode === 404)) {
            errorDiagnostics.warn("mail", "Detached SMTP relay retained its Cloud credential.");
            return c.json({ ok: true, cloudKeyRetained: true });
          }
        }
      }
      return c.json({ ok: true });
    });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function domainDependentsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.param("domain");
  if (!domain) return c.json({ error: "domain required" }, 400);
  try {
    validateDomain(domain);
    const deps = await countDomainDependents(serverId, domain, workerTenant(c));
    return c.json(deps);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

// ─── Mailboxes ───────────────────────────────────────────────────────────────

export async function listMailboxesHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.query("domain");
  if (!domain) return c.json({ error: "domain query param required" }, 400);
  try {
    const rows = await listMailboxes(serverId, domain, workerTenant(c));
    return c.json({ mailboxes: rows });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function getMailboxHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const email = c.req.param("email");
  if (!email) return c.json({ error: "email required" }, 400);
  try {
    const row = await getMailbox(serverId, email, workerTenant(c));
    if (!row) return c.json({ error: "Mailbox not found" }, 404);
    return c.json({ mailbox: row });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function createMailboxHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const body = await c.req.json();
  try {
    const row = await createMailbox(serverId, {
      localPart: String(body.localPart ?? ""),
      domain: String(body.domain ?? ""),
      password: String(body.password ?? ""),
      name: body.name ? String(body.name) : undefined,
      quotaMB: body.quotaMB != null ? Number(body.quotaMB) : undefined,
    }, workerTenant(c));
    return c.json({ mailbox: row }, 201);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof MailboxExistsError || err instanceof PlatformMailboxProtectedError) {
      return c.json({ error: err.message }, 409);
    }
    return errorJson(c, err);
  }
}

export async function updateMailboxHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const email = c.req.param("email");
  if (!email) return c.json({ error: "email required" }, 400);
  const body = await c.req.json();
  try {
    const row = await updateMailbox(serverId, email, {
      name: body.name != null ? String(body.name) : undefined,
      password: body.password ? String(body.password) : undefined,
      quotaMB: body.quotaMB != null ? Number(body.quotaMB) : undefined,
      active: body.active != null ? Boolean(body.active) : undefined,
    }, workerTenant(c), () => permission.assert(ctx, {
      resourceType: "mail_server", resourceId: serverId, action: "admin",
    }));
    return c.json({ mailbox: row });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof MailboxNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof PlatformMailboxProtectedError) {
      return c.json({ error: err.message }, 409);
    }
    return errorJson(c, err);
  }
}

/**
 * Explicit repair surface for the protected Openship sender. This is the only
 * admin endpoint allowed to rotate it; ordinary mailbox CRUD rejects the same
 * address so state-file credentials and the Dovecot hash cannot drift again.
 */
export async function rotatePlatformMailboxHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), {
    resourceType: "mail_server",
    resourceId: serverId,
    action: "admin",
  });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }

  try {
    const creds = await ensureOpenshipPlatformMailbox(serverId, { rotate: true });
    // A prior nodemailer transport may still hold the old password for up to a
    // minute. Drop it immediately; the next send rebuilds from the new state.
    invalidatePlatformTransport(serverId);
    return c.json({ ok: true, email: creds.email, rotated: creds.rotated });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof PlatformMailboxError) {
      return c.json({ error: err.message }, 409);
    }
    return errorJson(c, err);
  }
}

export async function deleteMailboxHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const email = c.req.param("email");
  if (!email) return c.json({ error: "email required" }, 400);
  const hard = c.req.query("hard") === "true";

  try {
    if (hard) {
      await hardDeleteMailbox(serverId, email, workerTenant(c));
    } else {
      await softDeleteMailbox(serverId, email, (ctx.user.email || ctx.user.name || ctx.userId || "unknown"), workerTenant(c));
    }
    return c.json({ ok: true, mode: hard ? "hard" : "soft" });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof MailboxNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof PlatformMailboxProtectedError) {
      return c.json({ error: err.message }, 409);
    }
    return errorJson(c, err);
  }
}

// ─── Admin panel - aliases / forwards / catch-all ────────────────────────────

export async function listAliasesHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const domain = c.req.query("domain");
  if (!domain) return c.json({ error: "domain query param required" }, 400);
  try {
    const rows = await listAliases(serverId, domain, workerTenant(c));
    return c.json({ aliases: rows });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function createAliasHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const body = await c.req.json();
  try {
    const row = await createAlias(serverId, {
      domain: String(body.domain ?? ""),
      localPart: body.localPart ? String(body.localPart) : undefined,
      isCatchAll: Boolean(body.isCatchAll),
      destination: String(body.destination ?? ""),
    }, workerTenant(c));
    return c.json({ alias: row }, 201);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof AliasExistsError) {
      return c.json({ error: err.message }, 409);
    }
    if (err instanceof AliasConflictsWithMailboxError) {
      return c.json({ error: err.message }, 409);
    }
    return errorJson(c, err);
  }
}

export async function updateAliasHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const idParam = c.req.param("id");
  const id = Number(idParam);
  if (!idParam || !Number.isInteger(id)) {
    return c.json({ error: "id must be an integer" }, 400);
  }
  const body = await c.req.json();
  if (body.active == null) {
    return c.json({ error: "active is required" }, 400);
  }
  try {
    const row = await updateAliasActive(serverId, id, Boolean(body.active), workerTenant(c));
    return c.json({ alias: row });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof AliasNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return errorJson(c, err);
  }
}

export async function deleteAliasHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const idParam = c.req.param("id");
  const id = Number(idParam);
  if (!idParam || !Number.isInteger(id)) {
    return c.json({ error: "id must be an integer" }, 400);
  }
  try {
    await deleteAlias(serverId, id, workerTenant(c));
    return c.json({ ok: true });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof AliasNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return errorJson(c, err);
  }
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export async function getStatsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    const stats = await getMailServerStats(serverId, {
      excludeDomain: c.req.query("excludeDomain"),
      excludeMailboxes: c.req.queries("excludeMailbox"),
      namespace: workerTenant(c),
      includeInbox: c.req.query("inbox") === "1",
    });
    return c.json(stats);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

// ─── Test email ──────────────────────────────────────────────────────────────

export async function sendTestEmailHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "write" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const body = await c.req.json();
  try {
    const result = await sendTestEmail(serverId, {
      to: String(body.to ?? ""),
      fromDomain:
        typeof body.fromDomain === "string" && body.fromDomain.trim()
          ? body.fromDomain
          : undefined,
    });
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof TestEmailError) {
      return c.json({ error: err.message }, 400);
    }
    return errorJson(c, err);
  }
}

// ─── DNS health scan ─────────────────────────────────────────────────────────

export async function getDnsScanHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    // Optional ?domain= scopes the scan to an additional domain; omitted
    // falls back to the primary install domain inside scanDns.
    const domain = c.req.query("domain");
    const result = await scanDns(serverId, domain);
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

// ─── Component actions (Health tab) ──────────────────────────────────────────

export async function runComponentActionHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const key = c.req.param("key");
  if (!key) return c.json({ error: "key is required" }, 400);
  const action = c.req.param("action") as ComponentAction | undefined;
  if (!action) return c.json({ error: "action is required" }, 400);
  try {
    const result = await runComponentAction(serverId, key, action);
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof UnknownComponentError) {
      return c.json({ error: err.message }, 400);
    }
    return errorJson(c, err);
  }
}

export async function restartAllComponentsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "admin" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  try {
    const result = await restartAllComponents(serverId);
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function getComponentLogsHandler(c: Context) {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), { resourceType: "mail_server", resourceId: serverId, action: "read" });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
  const key = c.req.param("key");
  if (!key) return c.json({ error: "key is required" }, 400);
  const linesParam = c.req.query("lines");
  const requested = linesParam ? Number(linesParam) : undefined;
  try {
    const result = await getComponentLogs(serverId, key, requested);
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    if (err instanceof UnknownComponentError) {
      return c.json({ error: err.message }, 400);
    }
    return errorJson(c, err);
  }
}

async function guardFail2ban(c: Context, action: "read" | "admin") {
  const guard = assertNotCloud(c);
  if (guard) return guard;
  const serverId = param(c, "serverId");
  await permission.assert(getRequestContext(c), {
    resourceType: "mail_server",
    resourceId: serverId,
    action,
  });
  const ctx = getRequestContext(c);
  if (!(await isServerInOrg(ctx, serverId))) {
    return c.json({ error: "Server not found" }, 404);
  }
}

export async function getFail2banStatusHandler(c: Context) {
  const rejected = await guardFail2ban(c, "read");
  if (rejected) return rejected;
  const serverId = param(c, "serverId");
  try {
    const { jail } = parseInput(MailRequestSchemas.fail2banStatus, c.req.query());
    const result = await getFail2banStatus(serverId, jail);
    const canManage = await checkPermissionOnResource(getRequestContext(c), {
      resourceType: "mail_server",
      resourceId: serverId,
      action: "admin",
    });
    return c.json({ ...result, canManage });
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function banFail2banIpHandler(c: Context) {
  const rejected = await guardFail2ban(c, "admin");
  if (rejected) return rejected;
  const serverId = param(c, "serverId");
  try {
    const body = parseInput(MailRequestSchemas.fail2banBan, await c.req.json());
    const result = await banFail2banIp(serverId, body.ip, body.jail);
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

export async function unbanFail2banIpHandler(c: Context) {
  const rejected = await guardFail2ban(c, "admin");
  if (rejected) return rejected;
  const serverId = param(c, "serverId");
  try {
    const body = parseInput(MailRequestSchemas.fail2banUnban, await c.req.json());
    const result = await unbanFail2banIp(serverId, body.ip, body.jail);
    return c.json(result);
  } catch (err) {
    observeCaughtError(err, "api/modules/mail/admin/admin.controller");
    return errorJson(c, err);
  }
}

// ─── Error mapping ───────────────────────────────────────────────────────────

function errorJson(c: Context, err: unknown) {
  // A typed AppError already carries its status + code — MailEngineUnavailableError
  // is the one every read here can raise (a stopped engine / a legacy box whose
  // container never existed), and it must reach the panel as 409 +
  // MAIL_ENGINE_NOT_{INSTALLED,RUNNING} so the UI can offer the fix. Flattening it
  // to 500 is exactly what turned "your mail engine is stopped" into "API 500".
  // The central mapper owns that translation; don't restate it per error type.
  if (workerTenant(c) && (!(err instanceof AppError) || err.statusCode >= 500)) {
    errorDiagnostics.error("api/modules/mail/admin/admin.controller", `[MAIL ADMIN ERROR] ${requestTag(c)}`, err);
    return c.json({ error: "The mail server could not complete this operation." }, 500);
  }
  if (err instanceof AppError) return handleApiError(err, c);

  const message = safeErrorMessage(err);
  // The SSH+psql layer throws plain Error for any non-shape error
  // (connection failure, SQL syntax, validation). 500 is the right default;
  // typed errors above are caught and mapped to 4xx individually.
  //
  // Logged HERE because we answer the response ourselves: `app.onError` only sees
  // errors that were never caught, so every mail-admin 500 left the API log with
  // nothing but hono's `--> … 500` (the second half of GH-562). The AppError branch
  // above logs through `handleApiError`, so no path logs twice.
  errorDiagnostics.error("api/modules/mail/admin/admin.controller", `[MAIL ADMIN ERROR] ${requestTag(c)}`, err);
  return c.json({ error: message }, 500);
}
