/**
 * Additional domains keep their DNS records in MailServerState until removal.
 * Acknowledging publication dismisses the banner and leaves the records available
 * for later DNS checks. Primary domain setup uses the installer state.
 */

import { relayProvider } from "@repo/core";
import { sshManager } from "../../../lib/ssh-manager";
import { mailDnsRecords, readState, mutateState } from "../mail-state";
import type { DnsRecordSet, AdditionalDomainDns } from "../mail-state";
import { buildSpfValue } from "../mail.service";
import { relayForNewDomain, withSpfInclude } from "./outbound-relay.service";

// ─── Record set construction ─────────────────────────────────────────────────

/**
 * Compose the DNS-records bundle for an additional domain.
 *
 * The MX target comes from the installation's published DNS settings.
 * The domain's public DKIM key adds a TXT record when available.
 *
 * The optional `ipv4` / `ipv6` are the mail host's public IPs (the same
 * ones the primary install published as `A`/`AAAA` for `mail.<installDomain>`).
 * When provided, they're spliced into the SPF record alongside `mx` so
 * receivers can authorize without an extra MX→A lookup and so a brief
 * MX-resolution hiccup doesn't drop SPF=pass. The same SPF shape is used
 * for the primary install in step 11.
 */
export function buildDomainDnsRecords(
  mailHost: string,
  newDomain: string,
  dkimValue?: string,
  ipv4?: string | null,
  ipv6?: string | null,
  opts?: { spfInclude?: string },
): DnsRecordSet {
  // `spfInclude` is the outbound relay's provider token when one is active for
  // this domain — a no-op when absent, so direct-send domains are unaffected.
  const spfValue = withSpfInclude(buildSpfValue(ipv4, ipv6), opts?.spfInclude);
  return {
    mx: {
      type: "MX",
      name: newDomain,
      priority: 10,
      value: mailHost,
      required: true,
    },
    spf: {
      type: "TXT",
      name: newDomain,
      value: spfValue,
      required: true,
    },
    ...(dkimValue && {
      dkim: {
        type: "TXT",
        name: `dkim._domainkey.${newDomain}`,
        value: dkimValue,
        required: true,
      },
    }),
    dmarc: {
      type: "TXT",
      name: `_dmarc.${newDomain}`,
      value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${newDomain}`,
      required: true,
    },
  };
}

// ─── Per-domain DNS state persistence ────────────────────────────────────────

/**
 * Persist a freshly-generated record bundle for `domain` into the
 * on-server state file. Initial state is `acknowledgedAt: null` - the
 * dashboard's banner uses that to keep showing the "publish DNS" prompt
 * until the operator clicks "I've set the records".
 *
 * `postmasterPassword` is the auto-generated plaintext for the
 * `postmaster@<domain>` mailbox `createDomain` provisions at the same
 * time. The welcome test-email flow reads it to authenticate over SMTP
 * submission so the test message is sent AS the new domain (DKIM signs,
 * SPF aligns, DMARC passes). The install domain's equivalent lives in
 * `secrets.DOMAIN_ADMIN_PASSWD_PLAIN`.
 */
export async function recordDomainDns(
  serverId: string,
  domain: string,
  records: DnsRecordSet,
  postmasterPassword?: string,
): Promise<void> {
  await sshManager.withExecutor(serverId, async (exec) => {
    const result = await mutateState(exec, serverId, (state) => ({
      ...state,
      additionalDomains: {
        ...(state.additionalDomains ?? {}),
        [domain]: {
          records,
          acknowledgedAt: null,
          createdAt: new Date().toISOString(),
          ...(postmasterPassword ? { postmasterPassword } : {}),
        },
      },
    }));
    if (!result) {
      throw new Error(
        "Mail state file not found - can't record DNS records for new domain.",
      );
    }
  });
}

/** Read the same primary or additional records that the operator sees. Only
 * additional domains have a pending banner. Installation resumes separately. */
export async function getPublishableDomainDns(serverId: string, domain: string) {
  return sshManager.withExecutor(serverId, async (exec) => {
    const state = await readState(exec);
    if (!state) return null;
    const records = mailDnsRecords(state, domain);
    return records ? { records, primary: domain === state.domain } : null;
  });
}

// The stored state can also contain a postmaster password.
function publicDomainDns(domain: string, { records, createdAt, acknowledgedAt }: AdditionalDomainDns) {
  return { domain, records, createdAt, acknowledgedAt };
}

/**
 * Look up the saved DNS state for a domain. Returns null if no record set
 * was ever generated for it (e.g. primary install domain - that lives in
 * `state.dnsRecords` instead).
 */
export async function getDomainDnsState(serverId: string, domain: string) {
  return sshManager.withExecutor(serverId, async (exec) => {
    const state = await readState(exec);
    const entry = state?.additionalDomains?.[domain];
    return entry ? publicDomainDns(domain, entry) : null;
  });
}

/**
 * Mark a domain's DNS records as published by the operator. Sets
 * `acknowledgedAt` to now; the banner stops rendering once this flips.
 *
 * Idempotent - a second ack is a no-op (we don't bump the timestamp).
 */
export async function acknowledgeDomainDns(
  serverId: string,
  domain: string,
): Promise<void> {
  await sshManager.withExecutor(serverId, async (exec) => {
    const result = await mutateState(exec, serverId, (state) => {
      const existing = state.additionalDomains?.[domain];
      if (!existing) {
        throw new Error(`No saved DNS state for ${domain}`);
      }
      if (existing.acknowledgedAt) return state; // already acknowledged — no change
      return {
        ...state,
        additionalDomains: {
          ...state.additionalDomains,
          [domain]: { ...existing, acknowledgedAt: new Date().toISOString() },
        },
      };
    });
    if (!result) {
      throw new Error("Mail state file not found.");
    }
  });
}

/**
 * Clear the persisted DNS state for a domain. Called from `deleteDomain`
 * so the banner doesn't keep showing up after the domain row is gone.
 */
export async function deleteDomainDns(
  serverId: string,
  domain: string,
): Promise<void> {
  await sshManager.withExecutor(serverId, async (exec) => {
    await mutateState(exec, serverId, (state) => {
      if (!state.additionalDomains?.[domain]) return state;
      const { [domain]: _, ...rest } = state.additionalDomains;
      return { ...state, additionalDomains: rest };
    });
  });
}

/** Load the pending records and the self-hosted relay reminder in one server read. */
export async function listPendingDomainDns(serverId: string, ownedDomains?: ReadonlySet<string>) {
  return sshManager.withExecutor(serverId, async (exec) => {
    const state = await readState(exec);
    const pending = Object.entries(state?.additionalDomains ?? {})
      .filter(([domain, entry]) => !entry.acknowledgedAt && (!ownedDomains || ownedDomains.has(domain)))
      .map(([domain, entry]) => publicDomainDns(domain, entry));

    // Tenants never see the host's relay configuration.
    if (ownedDomains || !pending.length) return { pending };
    const relay = relayForNewDomain(state?.outboundRelay);
    if (!relay) return { pending };
    const provider = relayProvider(relay.provider);
    return { pending, relayName: provider.id === "custom" ? relay.host : provider.label };
  });
}
