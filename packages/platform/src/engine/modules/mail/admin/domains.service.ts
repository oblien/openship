/**
 * Domain CRUD for the mail admin panel.
 *
 * Wraps `vmail.domain` operations. The install creates the first domain
 * automatically (the one the operator entered in the wizard) - this module
 * lets them add more, list them with mailbox/alias counts, and remove them.
 *
 * Counters: `vmail.domain.mailboxes` and `vmail.domain.aliases` are
 * application-managed counters in iRedMail (not triggers). We keep them in
 * sync inside create/update/delete operations by recounting from the
 * authoritative `mailbox` / `forwardings` tables.
 */

import type { Static } from "@sinclair/typebox";
import type { MailRequestSchemas } from "@repo/contracts";
import { managedInboxMx } from "@repo/contracts/managed-mail";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import { validateMailDomain as validateDomain } from "../mail-domain";
import { sshManager } from "../../../lib/ssh-manager";
import { readState } from "../mail-state";
import { provisionDomainDkim, genSecret } from "../mail.service";
import { prepareAlias } from "./aliases.service";
import { execute, queryOne, queryRows, q, qInt, transaction } from "./psql-runner";
import { publishedMailHostname, safeErrorMessage } from "@repo/core";
import {
  buildDomainDnsRecords,
  recordDomainDns,
  deleteDomainDns,
} from "./domain-dns.service";
import { assertTenantDomain, ownedDomain, tenantDomainsSql } from "./tenant-domains";
import { createMailbox, hardDeleteMailbox, listMailboxes } from "./mailboxes.service";
import { relaySpfInclude } from "./outbound-relay.service";


export interface DomainRow {
  domain: string;
  description: string;
  mailboxes: number;
  aliases: number;
  /** Domain-wide max (0 = unlimited). */
  maxMailboxes: number;
  maxAliases: number;
  /** Default per-mailbox quota in MB (0 = no per-domain cap). */
  defaultQuotaMB: number;
  active: boolean;
  createdAt: string;
}

export type CreateDomainInput = Omit<Static<typeof MailRequestSchemas.createDomain>, "senderId">;

export type UpdateDomainInput = Static<typeof MailRequestSchemas.updateDomain>;

const SELECT_COLUMNS = `
  domain,
  description,
  mailboxes,
  aliases,
  mailboxes AS "maxMailboxes",
  aliases AS "maxAliases",
  maxquota AS "defaultQuotaMB",
  (active = 1) AS active,
  created::text AS "createdAt"
`;

/**
 * Note on counter columns: iRedMail overloads `vmail.domain.mailboxes` and
 * `.aliases` - they're used BOTH as the upper-limit cap AND as a live count.
 * iRedAdmin updates them on every create/delete. We follow that convention.
 * The "live count" is what we want to surface in the UI as `mailboxes` /
 * `aliases`, so we return them under those names. The `max*` aliases in
 * the SELECT above are pre-existing iRedAdmin terminology - we keep both
 * shapes so client-side code can read either intent without ambiguity.
 *
 * For now the UI doesn't differentiate "current count" vs "max" because
 * iRedMail conflates them. If we later split them apart we'd add an
 * `openship_meta` table on the mail VPS (NOT on openship's DB).
 */

export { recountDomain } from "./domain-counts";
export { validateMailDomain as validateDomain } from "../mail-domain";

export async function listDomains(serverId: string, namespace?: string): Promise<DomainRow[]> {
  return queryRows<DomainRow>(
    serverId,
    `SELECT${SELECT_COLUMNS} FROM domain ${namespace !== undefined ? `WHERE domain IN (${tenantDomainsSql(namespace)})` : ""} ORDER BY domain`,
  );
}

export async function getDomain(
  serverId: string,
  domain: string,
  namespace?: string,
): Promise<DomainRow | null> {
  validateDomain(domain);
  return queryOne<DomainRow>(
    serverId,
    `SELECT${SELECT_COLUMNS} FROM domain WHERE domain = ${q(domain.toLowerCase())}${ownedDomain(namespace)}`,
  );
}

export async function createDomain(
  serverId: string,
  input: CreateDomainInput,
  namespace?: string,
): Promise<{ row: DomainRow; dnsWarning?: string }> {
  validateDomain(input.domain);
  const domain = input.domain.trim().toLowerCase();
  // Hosted accounts provision their addresses separately. Shared tenants also
  // enforce this locally, even for a request from an older Cloud installation.
  const provisionPostmaster = namespace === undefined && input.createPostmaster !== false;
  const forwardTo = provisionPostmaster ? input.postmasterAlias?.trim() : undefined;

  // Duplicate check is implicit (PRIMARY KEY) but we surface a friendlier
  // error than psql's `duplicate key value violates unique constraint`.
  // A name is unique across this host. Only check availability here.
  const existing = await queryOne(serverId, `SELECT 1 FROM domain WHERE domain = ${q(domain)}`);
  if (existing) {
    throw new DomainExistsError(domain);
  }

  const insert = `INSERT INTO domain (
        domain, description,
        mailboxes, aliases, maxquota,
        active, created, modified
      ) VALUES (
        ${q(domain)},
        ${q(input.description ?? "")},
        ${qInt(input.maxMailboxes ?? 0)},
        ${qInt(input.maxAliases ?? 0)},
        ${qInt(input.defaultQuotaMB ?? 0)},
        1, NOW(), NOW()
      )`;
  if (forwardTo) {
    const alias = await prepareAlias(serverId, {
      domain, localPart: "postmaster", isCatchAll: false, destination: forwardTo,
    });
    // Commit the domain and forwarding together before provisioning DNS or DKIM.
    await transaction(serverId, [insert, ...alias.statements]);
  } else {
    // Shared workers check the verified domain reservation under the tenant login.
    await execute(serverId, insert);
  }

  // After the SQL insert succeeds, provision DKIM for the new domain
  // (amavis keypair + 50-user config splice + reload), then record the
  // MX/SPF/DKIM/DMARC bundle the operator needs to publish at their DNS
  // provider. Postfix already accepts mail for the new domain - these
  // records are about external senders finding the MX target and passing
  // SPF/DKIM/DMARC alignment.
  let postmasterPassword: string | undefined;
  let postmasterWarning: string | undefined;
  try {
    if (provisionPostmaster && !forwardTo) {
      postmasterPassword = genSecret(18);
      await createMailbox(serverId, {
        localPart: "postmaster",
        domain,
        password: postmasterPassword,
        name: "Postmaster",
      }, namespace);
    }
  } catch (err) {
    const message = safeErrorMessage(err);
    errorDiagnostics.warn("platform/engine/modules/mail/admin/domains.service",
      `createDomain: postmaster mailbox creation failed for ${domain}: ${message}`, err,
    );
    postmasterPassword = undefined;
    postmasterWarning =
      `Postmaster mailbox auto-creation failed for ${domain} (${message}). ` +
      `Create postmaster@${domain} from the Mailboxes tab to receive replies.`;
  }

  let dnsWarning: string | undefined;
  try {
    const { records, dkimError } = await sshManager.withExecutor(serverId, async (exec) => {
      const state = await readState(exec);
      if (!state?.domain) throw new Error("The mail server has no installation domain.");
      const mailHost = publishedMailHostname(state.domain, state.dnsRecords);
      if (namespace !== undefined) {
        // Shared inboxes receive here. The tenant's sending provider owns its signing keys.
        return { records: { mx: managedInboxMx(domain, mailHost) } };
      }
      const hostRecords = state.dnsRecords as Record<string, { value?: string }> | undefined;
      const relay = state.outboundRelay;
      const spfInclude = relay?.enabled && relay.scope !== "selected" ? relaySpfInclude(relay) : undefined;
      let dkimValue: string | undefined;
      let dkimError: string | undefined;
      try {
        dkimValue = await provisionDomainDkim(exec, domain);
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/mail/admin/domains.service");
        dkimError = safeErrorMessage(err);
      }
      return {
        records: buildDomainDnsRecords(mailHost, domain, dkimValue, hostRecords?.a?.value, hostRecords?.aaaa?.value, { spfInclude }),
        dkimError,
      };
    });
    await recordDomainDns(serverId, domain, records, postmasterPassword);
    if (dkimError) {
      dnsWarning = `Domain added, but DKIM provisioning failed: ${dkimError}. MX/SPF/DMARC records are still in the banner - DKIM can be added later.`;
    }
  } catch (err) {
    const message = safeErrorMessage(err);
    errorDiagnostics.warn("platform/engine/modules/mail/admin/domains.service",
      `createDomain: DNS record persistence failed for ${domain}: ${message}`, err,
    );
    dnsWarning = `DNS record persistence failed for ${domain}: ${message}`;
  }

  const row = await getDomain(serverId, domain, namespace);
  if (!row) throw new Error(`createDomain: row not found after INSERT for ${domain}`);
  const finalWarning = [dnsWarning, postmasterWarning].filter(Boolean).join(" ");
  return { row, dnsWarning: finalWarning || undefined };
}

export async function updateDomain(
  serverId: string,
  domain: string,
  patch: UpdateDomainInput,
  namespace?: string,
): Promise<DomainRow> {
  validateDomain(domain);
  const d = domain.toLowerCase();

  const sets: string[] = ["modified = NOW()"];
  if (patch.description !== undefined) {
    sets.push(`description = ${q(patch.description)}`);
  }
  if (patch.maxMailboxes !== undefined) {
    sets.push(`mailboxes = ${qInt(patch.maxMailboxes)}`);
  }
  if (patch.maxAliases !== undefined) {
    sets.push(`aliases = ${qInt(patch.maxAliases)}`);
  }
  if (patch.defaultQuotaMB !== undefined) {
    sets.push(`maxquota = ${qInt(patch.defaultQuotaMB)}`);
  }
  if (patch.active !== undefined) {
    sets.push(`active = ${patch.active ? 1 : 0}`);
  }

  if (sets.length === 1) {
    // Nothing to update - return current row without an UPDATE.
    const row = await getDomain(serverId, d, namespace);
    if (!row) throw new DomainNotFoundError(d);
    return row;
  }

  await execute(
    serverId,
    `UPDATE domain SET ${sets.join(", ")} WHERE domain = ${q(d)}${ownedDomain(namespace)}`,
  );

  const row = await getDomain(serverId, d, namespace);
  if (!row) throw new DomainNotFoundError(d);
  return row;
}

/**
 * Count active mailboxes + aliases that would be orphaned by deleting this
 * domain. Returns 0 when the domain is safe to drop.
 */
export async function countDomainDependents(
  serverId: string,
  domain: string,
  namespace?: string,
): Promise<{ mailboxes: number; aliases: number }> {
  validateDomain(domain);
  const d = domain.toLowerCase();
  const where = `domain = ${q(d)}${ownedDomain(namespace)}`;
  const row = await queryOne<{ mailboxes: number; aliases: number }>(
    serverId,
    `SELECT
       (SELECT COUNT(*)::int FROM mailbox WHERE ${where}) AS mailboxes,
       (SELECT COUNT(*)::int FROM forwardings WHERE ${where} AND is_alias = 1) AS aliases`,
  );
  return row ?? { mailboxes: 0, aliases: 0 };
}

/**
 * Delete a domain. Without `cascade`, refuses when mailboxes/aliases still
 * exist (caller should empty those first). With `cascade=true`, wipes every
 * mailbox (DB rows + Maildirs on disk) and every alias under the domain
 * before removing the domain row + `domain_admins` mappings.
 */
export async function deleteDomain(
  serverId: string,
  domain: string,
  options: { cascade?: boolean; namespace?: string } = {},
): Promise<void> {
  validateDomain(domain);
  const d = domain.toLowerCase();

  const { namespace } = options;
  if (namespace !== undefined) await assertTenantDomain(serverId, namespace, d);
  const where = `domain = ${q(d)}${ownedDomain(namespace)}`;
  const deps = await countDomainDependents(serverId, d, namespace);
  if ((deps.mailboxes > 0 || deps.aliases > 0) && !options.cascade) {
    throw new DomainHasDependentsError(d, deps);
  }

  if (options.cascade && (deps.mailboxes > 0 || deps.aliases > 0)) {
    // Cascade: hard-delete every mailbox (rows + Maildirs) and every alias
    // forwarding row for the domain.
    const mailboxes = await listMailboxes(serverId, d, namespace);
    for (const m of mailboxes) {
      // Postmaster of the install domain can't be hard-deleted, but the
      // install domain itself can't be dropped while it has a mailbox
      // anyway. For additional domains, postmaster is a regular mailbox
      // - we don't carry the install-domain guard here so let the lower
      // function decide.
      try {
        await hardDeleteMailbox(serverId, m.username, options.namespace);
      } catch (err) {
        observeCaughtError(err, "platform/engine/modules/mail/admin/domains.service");
        // Surface the first failure: leaving half-deleted state is worse
        // than aborting the cascade and letting the operator retry.
        throw new Error(
          `cascade delete: failed to remove mailbox ${m.username}: ${safeErrorMessage(err)}`,
        );
      }
    }
    // Wipe the remaining alias forwarding rows. Mailboxes own a
    // self-forwarding row that `hardDeleteMailbox` already removed; the
    // statement below cleans up everything else (is_alias=1, plus any
    // dangling forwards that pointed into the domain).
    await execute(
      serverId,
      `DELETE FROM forwardings WHERE ${where}`,
    );
  }

  await execute(
    serverId,
    `DELETE FROM domain_admins WHERE ${where};
     DELETE FROM domain WHERE ${where};`,
  );

  // Best-effort: drop any persisted DNS-pending banner state so the
  // dashboard doesn't keep nagging about a domain that no longer exists.
  await deleteDomainDns(serverId, d).catch((diagnosticFailure) => {
    observeCaughtError(diagnosticFailure, "platform/engine/modules/mail/admin/domains.service");
  });
}

// ─── Typed errors ────────────────────────────────────────────────────────────

export class DomainExistsError extends Error {
  constructor(public domain: string) {
    super(`Domain already exists: ${domain}`);
  }
}

export class DomainNotFoundError extends Error {
  constructor(public domain: string) {
    super(`Domain not found: ${domain}`);
  }
}

export class DomainHasDependentsError extends Error {
  constructor(
    public domain: string,
    public dependents: { mailboxes: number; aliases: number },
  ) {
    super(
      `Domain ${domain} still has ${dependents.mailboxes} mailbox(es) and ${dependents.aliases} alias(es). Remove them first.`,
    );
  }
}
