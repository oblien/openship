import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { ConflictError, generateId } from "@repo/core";
import type { Database } from "../client";
import { credential, project } from "../schema";

// ─── Types ───────────────────────────────────────────────────────────────────

export type Credential = typeof credential.$inferSelect;
export type NewCredential = typeof credential.$inferInsert;
type VerificationVerdict = { ok: boolean; reason?: string; email?: string };

// ─── Repository ──────────────────────────────────────────────────────────────

function matchesSelector(selector: string | null) {
  return selector === null ? isNull(credential.selector) : eq(credential.selector, selector);
}

/**
 * Storage for third-party credentials. Field validation and remote verification
 * live above this layer. Account changes also need a transactional check here
 * because project claims can be added during verification.
 *
 * Every read is org-scoped by construction: there is deliberately no `findById(id)`
 * without an organization, because the one thing this table must never do is hand one
 * tenant's secret to another.
 */
export function createCredentialRepo(db: Database) {
  function managedReleaseUses(organizationId: string, credentialId: string) {
    return and(
      eq(project.organizationId, organizationId),
      or(
        eq(project.importCredentialId, credentialId),
        eq(project.awsCredentialId, credentialId),
        eq(project.cloudflareCredentialId, credentialId),
      ),
    );
  }

  async function writeVerification(
    organizationId: string,
    id: string,
    verdict: VerificationVerdict,
    snapshot?: SQL,
    publicFields?: Credential["publicFields"],
  ): Promise<void> {
    const now = new Date();
    await db
      .update(credential)
      .set(
        verdict.ok
          ? { status: "active", lastVerifiedAt: now, lastError: null, updatedAt: now, publicFields }
          : {
              status: "invalid",
              lastError: (verdict.reason ?? "Rejected by the provider.").slice(0, 500),
              updatedAt: now,
            },
      )
      .where(and(eq(credential.organizationId, organizationId), eq(credential.id, id), snapshot));
  }

  return {
    /** Every credential for an org, newest first. */
    async listByOrg(organizationId: string): Promise<Credential[]> {
      return db.query.credential.findMany({
        where: eq(credential.organizationId, organizationId),
        orderBy: (c, { desc }) => desc(c.createdAt),
      });
    },

    /** One credential, scoped to its org — the only way to read a single row. */
    async findById(organizationId: string, id: string): Promise<Credential | undefined> {
      return db.query.credential.findFirst({
        where: and(eq(credential.organizationId, organizationId), eq(credential.id, id)),
      });
    },

    /**
     * The ACTIVE credential for a provider + resource, which is what a consumer asks for.
     *
     * `selector` must arrive already normalized (`normalizeCredentialSelector`) — matching
     * is exact, so a raw `https://GHCR.IO/` would find nothing. A null selector matches
     * only rows stored with NULL, never "any": an org-wide Cloudflare token must not be
     * returned as though it were a credential for some specific registry.
     *
     * Newest wins when an org somehow holds two for the same resource (possible across a
     * rename), so the answer is at least deterministic rather than storage-order.
     */
    async findActive(
      organizationId: string,
      provider: string,
      selector: string | null,
    ): Promise<Credential | undefined> {
      return db.query.credential.findFirst({
        where: and(
          eq(credential.organizationId, organizationId),
          eq(credential.provider, provider),
          eq(credential.status, "active"),
          matchesSelector(selector),
        ),
        orderBy: (c, { desc }) => desc(c.createdAt),
      });
    },

    /** Active credentials for a provider, optionally restricted to one destination. */
    async listActiveByProvider(
      organizationId: string,
      provider: string,
      selector?: string | null,
    ): Promise<Credential[]> {
      return db.query.credential.findMany({
        where: and(
          eq(credential.organizationId, organizationId),
          eq(credential.provider, provider),
          eq(credential.status, "active"),
          selector === undefined ? undefined : matchesSelector(selector),
        ),
        orderBy: (c, { desc }) => desc(c.createdAt),
      });
    },

    async create(
      data: Omit<NewCredential, "id" | "createdAt" | "updatedAt">,
    ): Promise<Credential> {
      const row = { id: generateId("cred"), ...data };
      await db.insert(credential).values(row);
      const created = await db.query.credential.findFirst({
        where: eq(credential.id, row.id),
      });
      if (!created) throw new Error("credential insert did not persist");
      return created;
    },

    /**
     * Patch a credential in place.
     *
     * `secretsEnc` is OMITTED from the patch type on purpose... it is not: a rotation must
     * be able to replace it. What callers must not do is pass `secretsEnc: undefined`
     * meaning "keep" — Drizzle would ignore the key, which is the behaviour we want, but
     * relying on that is easy to get wrong, so the service builds the patch explicitly.
     */
    async update(
      organizationId: string,
      id: string,
      patch: Partial<
        Pick<
          NewCredential,
          "name" | "selector" | "publicFields" | "secretsEnc" | "status" | "lastVerifiedAt" | "lastError"
        >
      >,
    ): Promise<Credential | undefined> {
      const scope = and(eq(credential.organizationId, organizationId), eq(credential.id, id));
      return db.transaction(async (tx) => {
        if (patch.publicFields) {
          // Verification runs outside the transaction. Serialize an account move
          // with reserveWorker's shared credential lock, then read fresh claims.
          const [current] = await tx
            .select({ provider: credential.provider, fields: credential.publicFields })
            .from(credential)
            .where(scope)
            .for("update");
          if (!current) return;
          if (
            current.provider === "cloudflare" &&
            current.fields.accountId !== patch.publicFields.accountId
          ) {
            const [claim] = await tx
              .select({ id: project.id })
              .from(project)
              .where(managedReleaseUses(organizationId, id))
              .limit(1);
            if (claim)
              throw new ConflictError(
                "Create a new connection to change the account of an active destination.",
              );
          }
        }
        const [updated] = await tx
          .update(credential)
          .set({ ...patch, updatedAt: new Date() })
          .where(scope)
          .returning();
        return updated;
      });
    },

    /** DNS reports an authorization failure by org and credential ID. */
    async markInvalid(organizationId: string, id: string, reason: string): Promise<void> {
      await writeVerification(organizationId, id, { ok: false, reason });
    },

    /** Record a redacted result against the same secret and destination that were checked. */
    async recordVerification(expected: Credential, verdict: VerificationVerdict): Promise<void> {
      await writeVerification(
        expected.organizationId,
        expected.id,
        verdict,
        and(
          eq(credential.provider, expected.provider),
          matchesSelector(expected.selector),
          eq(credential.publicFields, expected.publicFields),
          eq(credential.secretsEnc, expected.secretsEnc),
          eq(credential.status, expected.status),
        ),
        verdict.email ? { ...expected.publicFields, email: verdict.email } : undefined,
      );
    },

    async usedByManagedRelease(organizationId: string, credentialId: string): Promise<boolean> {
      const rows = await db
        .select({ id: project.id })
        .from(project)
        .where(managedReleaseUses(organizationId, credentialId))
        .limit(1);
      return rows.length > 0;
    },

    async remove(organizationId: string, id: string): Promise<void> {
      await db
        .delete(credential)
        .where(and(eq(credential.organizationId, organizationId), eq(credential.id, id)));
    },

    /**
     * Does another row already claim this (provider, selector, name)?
     *
     * Mirrors the unique index — including its `COALESCE(selector, '')`, because a NULL
     * selector compares as distinct in SQL and a plain `=` check would report "free" for a
     * name that the index will then reject with a 500.
     */
    async nameTaken(
      organizationId: string,
      provider: string,
      selector: string | null,
      name: string,
      exceptId?: string,
    ): Promise<boolean> {
      const rows = await db.query.credential.findMany({
        where: and(
          eq(credential.organizationId, organizationId),
          eq(credential.provider, provider),
          eq(credential.name, name),
          sql`COALESCE(${credential.selector}, '') = COALESCE(${selector ?? null}, '')`,
        ),
        columns: { id: true },
      });
      return rows.some((r) => r.id !== exceptId);
    },
  };
}
