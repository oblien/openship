/**
 * DNS credential storage + the two operations the domains module needs from it:
 * write a domain's records, and take them back down again.
 *
 * Read paths NEVER decrypt. The list endpoint returns the same constant mask the
 * env-var endpoints use, so "show me my credentials" can't be turned into a
 * partial token disclosure, and a rotated `BETTER_AUTH_SECRET` can't 500 the
 * list (`decryptSecretField` throws on a key mismatch — it does not return null).
 * A token that stopped working surfaces through `status`, set by the
 * provisioning path, which is the only place we legitimately hold plaintext.
 */

import { createHash, randomUUID } from "node:crypto";
import { cacheStore } from "../../lib/cache-store";
import { createProvisionLock } from "../../lib/provision-lock";
import { reportCaughtError as observeCaughtError, diagnostics as errorDiagnostics } from "@repo/core/diagnostics";
import {
  AppError,
  cloudflareDiscoveryOnly,
  cloudAccountDnsEnabled,
  computeProviderForCredential,
  ConflictError,
  ENV_MASK,
  NotFoundError,
  safeErrorMessage,
} from "@repo/core";
import { repos, type DnsCredential } from "@repo/db";
import { encryptSecretField, decryptSecretField } from "../../lib/credential-encryption";
import { listDnsProviders, resolveDnsProvider } from "./registry";
import { listCloudflareZones } from "./providers/cloudflare.provider";
import { getConnectionAccess } from "../credentials/connection-authorization";
import * as credentialService from "../credentials/credential.service";
import { listProviderCredentials } from "../credentials/credential.service";
import {
  DnsApiError,
  DnsProviderNotReadyError,
  dnsRecordSnapshot,
  staleDnsPlan,
  isOpenshipManaged,
  selectDnsRecord,
  type DnsProviderCredentials,
  type DnsProvider,
  type DnsProviderName,
  type DnsRecord,
  type DnsRecordInput,
  type DnsZone,
} from "./types";
import { normalizeName } from "./names";

export interface SanitizedDnsCredential {
  id: string;
  organizationId: string;
  provider: string;
  name: string;
  /** "active" | "invalid" */
  status: string;
  /** Always the constant mask. There is no endpoint that reveals the token. */
  tokenMasked: string;
  discoveryOnly: boolean;
  lastVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function sanitizeCredential(cred: DnsCredential): SanitizedDnsCredential {
  return {
    id: cred.id,
    organizationId: cred.organizationId,
    provider: cred.provider,
    name: cred.name,
    status: cred.status,
    tokenMasked: ENV_MASK,
    discoveryOnly: false,
    lastVerifiedAt: cred.lastVerifiedAt,
    createdAt: cred.createdAt,
    updatedAt: cred.updatedAt,
  };
}

/**
 * These endpoints are a VIEW over the generic `credential` store, not a second store.
 *
 * They stay while the Credentials screen replaces them so nothing breaks mid-migration —
 * but they read and write the same rows, because a token connected here and listed there
 * disagreeing would be worse than either UI alone.
 */
function asDnsCredential(
  organizationId: string,
  row: {
    publicFields: Record<string, string>;
    id: string;
    provider: string;
    name: string;
    status: string;
    lastVerifiedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  },
): SanitizedDnsCredential {
  return {
    id: row.id,
    organizationId,
    provider: row.provider,
    name: row.name,
    status: row.status,
    discoveryOnly: cloudflareDiscoveryOnly(row.provider, row.publicFields),
    // Unchanged guarantee: no endpoint returns the token, or a prefix of it.
    tokenMasked: ENV_MASK,
    lastVerifiedAt: row.lastVerifiedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** A credential row this view owns: one a registered DNS provider can use. */
function isDnsProvider(provider: string): boolean {
  return (listDnsProviders() as string[]).includes(provider);
}

function isDnsConnection(row: { provider: string; publicFields: Record<string, string> }) {
  return isDnsProvider(row.provider) && (!computeProviderForCredential(row.provider) || cloudAccountDnsEnabled(row.publicFields));
}

export async function listCredentialZones(organizationId: string, id: string) {
  const access = await getConnectionAccess(
    organizationId,
    id,
    (provider): provider is "cloudflare" => provider === "cloudflare",
  );
  return listCloudflareZones(access.secrets.apiToken);
}

export async function listCredentials(organizationId: string): Promise<SanitizedDnsCredential[]> {
  const rows = await credentialService.listCredentials(organizationId);
  return rows
    .filter(isDnsConnection)
    .map((r) => asDnsCredential(organizationId, r));
}

export async function getCredential(
  organizationId: string,
  id: string,
): Promise<SanitizedDnsCredential | null> {
  const row = await credentialService.getCredential(organizationId, id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/dns/dns-credential.service"); return null; });
  if (!row || !isDnsConnection(row)) return null;
  return asDnsCredential(organizationId, row);
}

export async function addCredential(
  organizationId: string,
  input: { provider: string; name: string; apiToken: string },
): Promise<SanitizedDnsCredential> {
  // The credential service verifies with the provider before storing — the same rule this
  // function used to enforce with `provider.preflight`, now applied to every provider.
  const row = await credentialService.createCredential(organizationId, {
    provider: resolveDnsProvider(input.provider).name,
    name: input.name,
    // Org-wide: the token addresses every zone it can see, so there is nothing to scope it
    // to, and the unique index treats a NULL selector as "" so labels stay unique.
    selector: null,
    values: { apiToken: input.apiToken },
  });
  return asDnsCredential(organizationId, row);
}

export async function removeCredential(organizationId: string, id: string): Promise<void> {
  const existing = await credentialService.getCredential(organizationId, id).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/modules/dns/dns-credential.service"); return null; });
  if (!existing || !isDnsConnection(existing)) throw new NotFoundError("DNS credential", id);
  if (computeProviderForCredential(existing.provider)) {
    await credentialService.updateCredential(organizationId, id, { values: { manageDns: "off" } });
    return;
  }
  await credentialService.deleteCredential(organizationId, id);
}

/* ────── Zone resolution ─────────────────────────────────────────── */

export interface MatchedDnsManager {
  credentialName: string;
  revision: string;
  credentialId: string;
  provider: DnsProvider;
  zone: DnsZone;
  credentials: DnsProviderCredentials;
}

/**
 * Why "no manager" happened, because the three cases need different words.
 *
 *   none          → asked, and no connected provider hosts this zone. Normal:
 *                   the operator just hasn't delegated this domain to us.
 *   unauthorized  → a stored token was rejected (or can't be decrypted). The
 *                   operator has to act; plan/apply/release mark it invalid.
 *                   Carries the credential and its provider so the dashboard
 *                   reconnects THAT token rather than guessing.
 *   unavailable   → the provider was rate-limited or down. Nothing is wrong with
 *                   the configuration and nothing should be marked invalid.
 */
export type DnsManagerLookup =
  | { status: "matched"; manager: MatchedDnsManager }
  | { status: "none" }
  | { status: "unavailable"; reason: string }
  | { status: "unauthorized"; credentialId: string; provider: DnsProviderName; reason: string };

export async function resolveDnsManager(
  organizationId: string,
  hostname: string,
  options: {
    allowInactiveZone?: boolean;
    review?: Pick<ReviewedDnsPlan, "provider" | "credentialId" | "revision">;
  } = {},
): Promise<DnsManagerLookup> {
  // The generic credential store is the single source of truth: `dns_credential` was one
  // of three places Openship kept a third-party secret, each with its own shape and form.
  // Rows land here via the boot backfill (see credential-backfill.ts) — SQL could not do
  // that copy, because the old column is an `enc1:` envelope over the RAW token and the new
  // one is over a JSON object, and the key is app-side.
  //
  // listProviderCredentials, not a single lookup: zone ownership is discovered by ASKING
  // each token which zones it can see, so a second token owning a second zone needs the
  // whole list. Try the oldest credentials first across all providers, so adding
  // another token does not replace an existing connection for the same zone.
  const credentials = (
    await Promise.all(
      (options.review ? [options.review.provider] : listDnsProviders()).map(async (name) =>
        (await listProviderCredentials(organizationId, name, options.review?.credentialId)).map(
          (cred) => ({
            ...cred,
            providerName: name,
          }),
        ),
      ),
    )
  )
    .flat()
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  if (credentials.length === 0) return { status: "none" };

  // Remembered, not returned immediately: a second credential may still own this
  // zone, and one broken token shouldn't hide a working one.
  let unauthorized: { credentialId: string; provider: DnsProviderName; reason: string } | null =
    null;
  let unavailable: string | null = null;

  for (const cred of credentials) {
    if (options.review && cred.revision !== options.review.revision) throw staleDnsPlan();
    // Discovery connections can list zones. A DNS writer requires an independent grant.
    if (cloudflareDiscoveryOnly(cred.providerName, cred.publicFields)) continue;
    const cloud = computeProviderForCredential(cred.providerName);
    if (cloud && !cloudAccountDnsEnabled(cred.publicFields)) continue;
    if (!cred.readable) {
      // Almost always a rotated BETTER_AUTH_SECRET, or a cross-instance restore that
      // blanked the envelope. Same operator action as a revoked token: re-paste it. Kept
      // as a REASON rather than skipped, so this does not read as "no DNS provider".
      unauthorized ??= {
        credentialId: cred.id,
        provider: cred.providerName,
        reason: "Stored token could not be decrypted. Re-connect the credential.",
      };
      continue;
    }
    const apiToken = cred.secrets.apiToken?.trim();
    if (!apiToken && !cloud) {
      // A row without a token can only be re-entered; never send an empty bearer.
      unauthorized ??= {
        credentialId: cred.id,
        provider: cred.providerName,
        reason: "Stored credential has no API token. Re-connect the credential.",
      };
      continue;
    }

    try {
      const provider = resolveDnsProvider(cred.providerName);
      let access: DnsProviderCredentials;
      if (cloud) {
        const { cloudAccount } = await import("../credentials/cloud-account");
        const account = cloudAccount(cloud, organizationId, cred.publicFields, cred.secrets);
        if (!account.dns) continue;
        access = { cloudDns: { ...account.dns(), organizationId } };
      } else access = { apiToken };
      const zone = await provider.findZone(access, hostname);
      // Writes require an active zone. Cleanup also needs access to owned records
      // left in a zone after the operator moved their nameservers elsewhere.
      if (zone && (zone.status === "active" || options.allowInactiveZone)) {
        return {
          status: "matched",
          manager: {
            credentialId: cred.id,
            credentialName: cred.name,
            revision: cred.revision,
            provider,
            zone,
            credentials: access,
          },
        };
      }
    } catch (err) {
      if (err instanceof DnsApiError && err.isAuthFailure) {
        unauthorized ??= {
          credentialId: cred.id,
          provider: cred.providerName,
          reason: safeErrorMessage(err),
        };
        continue;
      }
      if (err instanceof DnsApiError) {
        unavailable ??= safeErrorMessage(err);
        continue;
      }
      throw err;
    }
  }

  if (unauthorized) return { status: "unauthorized", ...unauthorized };
  if (unavailable) return { status: "unavailable", reason: unavailable };
  return { status: "none" };
}

/** Flag a credential the provider rejected so the UI can show it needs attention. */
export async function markCredentialInvalid(
  organizationId: string,
  credentialId: string,
): Promise<void> {
  await repos.credential
    .markInvalid(organizationId, credentialId, "The DNS provider rejected this token.")
    .catch((err: unknown) =>
      errorDiagnostics.warn("platform/engine/modules/dns/dns-credential.service", "[dns] could not mark credential invalid:", safeErrorMessage(err), err),
    );
}

/* ────── Record provisioning ─────────────────────────────────────── */

/**
 * What we determined about a record relative to the zone, before touching it.
 *
 *   create   → nothing answers this name+type yet.
 *   update   → an Openship-managed record exists; we rewrite it in place.
 *   adopt    → one existing record we did NOT create; apply repoints it (that is
 *              what connecting a domain means) but leaves its ownership alone.
 *   in-sync  → a record already answers with exactly the value we'd write.
 *   conflict → more than one record answers and none is ours (a round-robin A set
 *              or multi-host MX the operator maintains); we never overwrite it.
 */
export type RecordPlanAction = "create" | "update" | "adopt" | "in-sync" | "conflict";

export interface DnsRecordOutcome {
  name: string;
  type: string;
  /** applied = created/updated/adopted; skipped = already in place or no value yet; failed = see error. */
  outcome: "applied" | "skipped" | "failed";
  /** The pre-write classification, so a status log can say what happened. */
  action?: RecordPlanAction;
  error?: string;
}

export interface DnsProvisionResult {
  /** True only when a provider managed the zone AND every record is in place. */
  provisioned: boolean;
  /** Present when we did not (or could not) act — safe to show an operator. */
  reason?: string;
  records: DnsRecordOutcome[];
}

export interface DnsRecordPlan {
  name: string;
  type: string;
  action: RecordPlanAction;
  /** The value apply would write. */
  desired: string;
  /** The value of the record apply would touch, when one already exists. */
  current?: string;
}

/**
 * A read-only preview of what apply would do — the on-demand button's input.
 *
 * `status` is the `resolveDnsManager` discriminant: `matched` means a connected
 * provider owns the zone and `records` carries a per-record action; every other
 * status means we can't (or don't) manage it and `records` is empty.
 */
export interface DnsPlanResult {
  planId?: string;
  zoneId?: string;
  credentialName?: string;
  status: DnsManagerLookup["status"];
  /** The matched provider, or for `unauthorized` the provider whose token was rejected. */
  provider?: DnsProviderName;
  /** For `unauthorized`: the credential to reconnect. */
  credentialId?: string;
  zoneName?: string;
  /** Present for unauthorized/unavailable — safe to show an operator. */
  reason?: string;
  records: DnsRecordPlan[];
}

/**
 * Classify one desired record against the zone WITHOUT writing — the shared
 * decision behind both the plan preview and the apply loop, so they can never
 * disagree about what a press will do.
 */
async function classifyRecord(
  provider: DnsProvider,
  credentials: DnsProviderCredentials,
  zone: DnsZone,
  desired: DnsRecordInput,
): Promise<{
  action: RecordPlanAction;
  snapshot: string;
  current?: string;
  appendBase?: DnsRecord[];
}> {
  const name = normalizeName(desired.name);
  const zoneName = normalizeName(zone.name);
  if (desired.append && name !== zoneName && !name.endsWith(`.${zoneName}`)) {
    return {
      action: "conflict",
      snapshot: "outside-zone",
      current: "Outside the connected DNS zone",
    };
  }
  const existing = await provider.listRecords(credentials, zone.id, {
    name: desired.name,
    type: desired.type,
  });
  const snapshot = dnsRecordSnapshot(existing);
  const content = provider.formatContent?.(desired.type, desired.content) ?? desired.content;
  const { target, conflict } = selectDnsRecord(existing, content, desired);
  if (conflict)
    return { snapshot, action: "conflict", current: `${existing.length} existing records` };
  if (!target)
    return { snapshot, action: "create", appendBase: desired.append ? existing : undefined };
  if (
    target.content === content &&
    (desired.append ||
      ((desired.proxied === undefined || target.proxied === desired.proxied) &&
        (desired.priority === undefined || target.priority === desired.priority)))
  )
    return { snapshot, action: "in-sync", current: target.content };
  return {
    snapshot,
    action: isOpenshipManaged(target) ? "update" : "adopt",
    current: target.content,
  };
}

export interface DnsReviewScope {
  domainId: string;
  userId: string;
  serverId?: string;
}

interface ReviewedDnsPlan {
  credentialId: string;
  revision: string;
  zoneId: string;
  zoneName: string;
  provider: DnsProviderName;
  desiredHash: string;
  records: Array<{ snapshot: string; action: RecordPlanAction; contentHash: string }>;
}

const reviewStore = () => cacheStore<ReviewedDnsPlan>("project-dns-plan-v1", { maxSize: 2000 });
const reviewKey = (org: string, scope: DnsReviewScope, id: string) =>
  JSON.stringify([org, scope.userId, scope.domainId, scope.serverId ?? null, id]);
const wireContentHash = (provider: DnsProvider, input: DnsRecordInput) =>
  createHash("sha256")
    .update(provider.formatContent?.(input.type, input.content) ?? input.content)
    .digest("hex");
const desiredHash = (hostname: string, desired: DnsRecordInput[]) =>
  createHash("sha256")
    .update(JSON.stringify([hostname, desired]))
    .digest("hex");

/**
 * Preview what `apply` would do to `desired`, reading only. Powers the
 * on-demand "Auto-configure DNS" button: the operator sees create/update/adopt/
 * in-sync/conflict per record before anything is written.
 *
 * Records with no value yet (`buildRecords` uses "" for "unknown") are dropped —
 * there is nothing to plan for a record whose target we can't determine.
 */
export async function planRecords(
  organizationId: string,
  hostname: string,
  desired: DnsRecordInput[],
  scope?: DnsReviewScope,
): Promise<DnsPlanResult> {
  const provisionable = desired.filter((r) => r.content);
  if (provisionable.length === 0) return { status: "none", records: [] };

  const lookup = await resolveDnsManager(organizationId, hostname);
  if (lookup.status === "unauthorized") {
    await markCredentialInvalid(organizationId, lookup.credentialId);
    return {
      status: "unauthorized",
      provider: lookup.provider,
      credentialId: lookup.credentialId,
      reason: lookup.reason,
      records: [],
    };
  }
  if (lookup.status !== "matched") {
    return {
      status: lookup.status,
      ...(lookup.status === "unavailable" ? { reason: lookup.reason } : {}),
      records: [],
    };
  }

  const { provider, zone, credentials } = lookup.manager;
  const records: DnsRecordPlan[] = [];
  const observations: ReviewedDnsPlan["records"] = [];
  for (const input of provisionable) {
    try {
      const { action, current, snapshot } = await classifyRecord(
        provider,
        credentials,
        zone,
        input,
      );
      if (scope)
        observations.push({
          action,
          snapshot,
          contentHash: wireContentHash(provider, input),
        });
      records.push({
        name: input.name,
        type: input.type,
        action,
        desired: input.content,
        ...(current !== undefined ? { current } : {}),
      });
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/dns/dns-credential.service");
      // A list that failed on auth or transport is "couldn't check", never a
      // half-plan the operator might apply against — collapse to the lookup's
      // own vocabulary.
      if (err instanceof DnsApiError && err.isAuthFailure) {
        await markCredentialInvalid(organizationId, lookup.manager.credentialId);
        return {
          status: "unauthorized",
          provider: provider.name,
          credentialId: lookup.manager.credentialId,
          reason: safeErrorMessage(err),
          records: [],
        };
      }
      return { status: "unavailable", reason: safeErrorMessage(err), records: [] };
    }
  }

  const result: DnsPlanResult = {
    status: "matched",
    provider: provider.name,
    zoneName: zone.name,
    records,
  };
  if (scope) {
    const { credentialId, credentialName, revision } = lookup.manager;
    const planId = randomUUID();
    const store = await reviewStore();
    await store.set(
      reviewKey(organizationId, scope, planId),
      {
        credentialId,
        revision,
        zoneId: zone.id,
        zoneName: zone.name,
        provider: provider.name,
        desiredHash: desiredHash(hostname, desired),
        records: observations,
      },
      600,
    );
    Object.assign(result, { credentialId, credentialName, zoneId: zone.id, planId });
  }
  return result;
}

export async function applyReviewedRecords(
  org: string,
  hostname: string,
  desired: DnsRecordInput[],
  scope: DnsReviewScope,
  planId: string,
): Promise<DnsProvisionResult> {
  if (!planId) throw staleDnsPlan();
  const store = await reviewStore();
  const key = reviewKey(org, scope, planId);
  const review = await store.get(key);
  if (!review) throw staleDnsPlan();
  // This is also the credential rotation/deletion lock. Two Apply requests cannot
  // consume the same preview, or switch credentials while its writes are in flight.
  return createProvisionLock(`connection:token:${org}:${review.credentialId}`).run(async () => {
    if (!(await store.get(key))) throw staleDnsPlan();
    await store.delete(key);
    if (review.desiredHash !== desiredHash(hostname, desired)) throw staleDnsPlan();
    const lookup = await resolveDnsManager(org, hostname, { review });
    if (lookup.status === "unauthorized") {
      await markCredentialInvalid(org, lookup.credentialId);
      return { provisioned: false, reason: lookup.reason, records: [] };
    }
    if (lookup.status === "unavailable")
      return { provisioned: false, reason: lookup.reason, records: [] };
    if (lookup.status === "none") throw staleDnsPlan();
    const { provider, credentials, zone, revision } = lookup.manager;
    if (
      provider.name !== review.provider ||
      revision !== review.revision ||
      zone.id !== review.zoneId ||
      zone.name !== review.zoneName
    )
      throw staleDnsPlan();
    const inputs = desired.filter((input) => input.content);
    const checked = [];
    try {
      for (const [index, input] of inputs.entries()) {
        const record = await classifyRecord(provider, credentials, zone, input);
        const expected = review.records[index];
        if (
          !expected ||
          record.snapshot !== expected.snapshot ||
          record.action !== expected.action ||
          wireContentHash(provider, input) !== expected.contentHash
        ) {
          throw staleDnsPlan();
        }
        checked.push(record);
      }
    } catch (error) {
      if (!(error instanceof DnsApiError)) throw error;
      if (error.isAuthFailure) await markCredentialInvalid(org, review.credentialId);
      return { provisioned: false, reason: safeErrorMessage(error), records: [] };
    }
    return writeRecords(org, lookup.manager, inputs, checked);
  });
}

/**
 * Write `desired` into whichever connected provider hosts the zone.
 *
 * Check-before-set: each record is classified first, so a record already in place
 * is reported (skipped) rather than rewritten, and a conflict the operator owns is
 * refused rather than clobbered. Every record is attempted independently — one
 * rejected value must not suppress the others. Failures are returned, not thrown.
 */
export async function provisionRecords(
  organizationId: string,
  hostname: string,
  desired: DnsRecordInput[],
): Promise<DnsProvisionResult> {
  // No reason attached: "there was nothing to write" is not something to report
  // to an operator, and external ingress legitimately produces no provider
  // inputs. The on-demand panel can keep showing the manual-record fallback.
  if (desired.length === 0) return { provisioned: false, records: [] };

  const lookup = await resolveDnsManager(organizationId, hostname);
  if (lookup.status === "unauthorized") {
    await markCredentialInvalid(organizationId, lookup.credentialId);
    return { provisioned: false, reason: lookup.reason, records: [] };
  }
  if (lookup.status === "unavailable") {
    return { provisioned: false, reason: lookup.reason, records: [] };
  }
  if (lookup.status === "none") {
    return { provisioned: false, records: [] };
  }

  return writeRecords(organizationId, lookup.manager, desired);
}

async function writeRecords(
  organizationId: string,
  manager: MatchedDnsManager,
  desired: DnsRecordInput[],
  reviewed?: Awaited<ReturnType<typeof classifyRecord>>[],
): Promise<DnsProvisionResult> {
  const { provider, zone, credentials } = manager;
  const records: DnsRecordOutcome[] = [];
  const appended = new Map<string, DnsRecord[]>();

  for (const [index, input] of desired.entries()) {
    // `buildRecords` uses "" for a value it could not determine ("unknown — show
    // a placeholder"). Writing that is a guaranteed provider rejection.
    if (!input.content) {
      records.push({ name: input.name, type: input.type, outcome: "skipped" });
      continue;
    }

    try {
      const { action, current, snapshot, appendBase } =
        reviewed?.[index] ?? (await classifyRecord(provider, credentials, zone, input));
      if (action === "in-sync") {
        records.push({ name: input.name, type: input.type, outcome: "skipped", action });
        continue;
      }
      if (action === "conflict") {
        records.push({
          name: input.name,
          type: input.type,
          outcome: "failed",
          action,
          error: input.append
            ? `Add this TXT record in the provider that hosts ${input.name}. ${current ?? ""}`.trim()
            : "Existing records here are not managed by Openship — remove or consolidate them first.",
        });
        continue;
      }
      if (reviewed && appendBase) {
        // Only our own successful appends may extend the reviewed record set.
        const key = JSON.stringify([normalizeName(input.name), input.type]);
        const added = appended.get(key) ?? [];
        const expected = added.length ? dnsRecordSnapshot([...appendBase, ...added]) : snapshot;
        const saved = await provider.upsertRecord(credentials, zone.id, input, expected);
        if (!added.some((record) => record.id === saved.id)) added.push(saved);
        appended.set(key, added);
      } else if (reviewed) {
        await provider.upsertRecord(credentials, zone.id, input, snapshot);
      } else {
        await provider.upsertRecord(credentials, zone.id, input);
      }
      records.push({ name: input.name, type: input.type, outcome: "applied", action });
    } catch (err) {
      if (reviewed && err instanceof AppError && err.code === "DNS_PLAN_STALE") {
        if (!records.some((record) => record.outcome === "applied")) throw err;
        records.push({ name: input.name, type: input.type, outcome: "failed", error: err.message });
        for (const pending of desired.slice(index + 1)) {
          records.push({ name: pending.name, type: pending.type, outcome: "skipped" });
        }
        return { provisioned: false, reason: err.message, records };
      }
      observeCaughtError(err, "platform/engine/modules/dns/dns-credential.service");
      if (err instanceof DnsApiError && err.isAuthFailure) {
        await markCredentialInvalid(organizationId, manager.credentialId);
      }
      records.push({
        name: input.name,
        type: input.type,
        outcome: "failed",
        error: safeErrorMessage(err),
      });
    }
  }

  const applied = records.filter((r) => r.outcome === "applied").length;
  const inSync = records.filter((r) => r.outcome === "skipped" && r.action === "in-sync").length;
  const failed = records.filter((r) => r.outcome === "failed");

  return {
    // In place = applied now, or already correct. Empty-value skips don't count:
    // "provisioned" must not be true for a domain whose records we never set.
    provisioned: failed.length === 0 && applied + inSync > 0,
    ...(failed.length > 0
      ? { reason: `${failed.length} of ${records.length} records could not be written.` }
      : {}),
    records,
  };
}

/**
 * Delete the records Openship created for `names`, and only those.
 *
 * Ownership is read off the provider-side comment marker. Name matching alone is
 * not enough: for an apex domain these names ARE the zone apex, where the
 * operator's MX, SPF TXT and CAA also live.
 */
export async function releaseRecords(
  organizationId: string,
  hostname: string,
  names: string[],
): Promise<{ deleted: number; reason?: string }> {
  const lookup = await resolveDnsManager(organizationId, hostname, { allowInactiveZone: true });
  if (lookup.status === "unauthorized") {
    await markCredentialInvalid(organizationId, lookup.credentialId);
  }
  if (lookup.status !== "matched") {
    return {
      deleted: 0,
      ...(lookup.status === "none" ? {} : { reason: lookup.reason }),
    };
  }

  const { provider, zone, credentials } = lookup.manager;
  let deleted = 0;

  for (const name of new Set(names)) {
    try {
      const found = await provider.listRecords(credentials, zone.id, { name });
      for (const record of found.filter(isOpenshipManaged)) {
        await provider.deleteRecord(credentials, zone.id, record.id);
        deleted++;
      }
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/dns/dns-credential.service");
      if (err instanceof DnsApiError && err.isAuthFailure) {
        await markCredentialInvalid(organizationId, lookup.manager.credentialId);
      }
      // Best effort by design: a domain must still be removable from Openship
      // when the provider is unreachable. The leftover record is visible in the
      // operator's zone; a blocked delete is not.
      return { deleted, reason: safeErrorMessage(err) };
    }
    // Bookkeeping whose record is already gone (deleted in the provider's console,
    // or an earlier delete whose marker cleanup failed). Not counted, and never a
    // reason to report the release as failed: the records themselves are handled.
    try {
      await provider.pruneOrphanedMarkers?.(credentials, zone.id, name);
    } catch (err) {
      observeCaughtError(err, "platform/engine/modules/dns/dns-credential.service");
    }
  }

  return { deleted };
}
