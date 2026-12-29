import { and, desc, eq, exists, gt, inArray, isNull, isNotNull, notExists, or, sql } from "drizzle-orm";
import {
  generateId,
  AppError,
  type GrantPermission,
  type ResourceType,
  type SourceAccessScope,
} from "@repo/core";
import type { Database } from "../client";
import { personalAccessToken, personalAccessTokenGrant } from "../schema";
import { insertPatGrants, type PatGrantInput } from "./personal-access-token-grant.repo";

// ─── Types ───────────────────────────────────────────────────────────────────

export type PersonalAccessToken = typeof personalAccessToken.$inferSelect;
export type NewPersonalAccessToken = typeof personalAccessToken.$inferInsert;
/** A token row with the secret hash projected out — safe to hand to callers. */
export type PublicPersonalAccessToken = Omit<PersonalAccessToken, "tokenHash">;

export interface CreatePatInput {
  userId: string;
  organizationId: string | null;
  name: string;
  tokenPrefix: string;
  /** SHA-256 hex of the full token. Plaintext is never stored. */
  tokenHash: string;
  readOnly: boolean;
  /** True when the token carries its own resource grants (see patGrant repo). */
  scoped?: boolean;
  expiresAt: Date | null;
}

async function insertPat(db: Pick<Database, "insert">, input: CreatePatInput): Promise<PersonalAccessToken> {
  const [row] = await db.insert(personalAccessToken).values({
    id: generateId("pat"), userId: input.userId, organizationId: input.organizationId,
    name: input.name, tokenPrefix: input.tokenPrefix, tokenHash: input.tokenHash,
    readOnly: input.readOnly, scoped: input.scoped ?? false, expiresAt: input.expiresAt,
  }).returning();
  return row!;
}

// ─── Repository ──────────────────────────────────────────────────────────────

export function createPersonalAccessTokenRepo(db: Database) {
  return {
    /** Internal delegation revalidation by identifier; no bearer material is returned. */
    async findById(id: string): Promise<PublicPersonalAccessToken | null> {
      const row = await db.query.personalAccessToken.findFirst({
        columns: { tokenHash: false },
        where: eq(personalAccessToken.id, id),
      });
      return row ?? null;
    },

    async create(input: CreatePatInput): Promise<PersonalAccessToken> {
      return insertPat(db, input);
    },

    /** A failed grant insert must never leave a partially configured live credential. */
    async createWithGrants(input: CreatePatInput, grants: readonly PatGrantInput[]): Promise<PersonalAccessToken> {
      return db.transaction(async tx => {
        const row = await insertPat(tx, input);
        if (input.scoped) await insertPatGrants(tx, row.id, grants);
        return row;
      });
    },

    /**
     * Resolve an ACTIVE token by the SHA-256 hash of the presented secret.
     * Returns null when missing, revoked, or expired. Lookup is by the full
     * hash (unique-indexed) — the secret carries full entropy, so equality on
     * the hash leaks nothing exploitable.
     */
    async findActiveByHash(tokenHash: string, usage: "platform" | "mail-submission" = "platform"): Promise<PersonalAccessToken | null> {
      const token = personalAccessToken;
      const grant = personalAccessTokenGrant;
      // Check the grant in the same indexed lookup, including on routes that
      // accept any authenticated user and would otherwise skip grant checks.
      const mailGrant = db.select({ id: grant.id }).from(grant)
        .where(and(eq(grant.tokenId, token.id), eq(grant.resourceType, "mail_sender")));
      const [row] = await db.select().from(token).where(and(
        eq(token.tokenHash, tokenHash), isNull(token.revokedAt),
        or(isNull(token.expiresAt), gt(token.expiresAt, new Date())),
        usage === "mail-submission" ? exists(mailGrant) : notExists(mailGrant),
      )).limit(1);
      return row ?? null;
    },

    /** Organization administrators manage application keys by their stored grant, never by display name. */
    async listMailSendKeys(organizationId: string, issuerId?: string) {
      const token = personalAccessToken;
      const grant = personalAccessTokenGrant;
      return db.select({ id: token.id, domainId: grant.resourceId, name: token.name, prefix: token.tokenPrefix,
        createdAt: token.createdAt, lastUsedAt: token.lastUsedAt })
        .from(token).innerJoin(grant, eq(grant.tokenId, token.id))
        .where(and(eq(token.organizationId, organizationId), eq(grant.resourceType, "mail_sender"),
          issuerId === undefined ? undefined : eq(token.userId, issuerId),
          isNull(token.revokedAt), or(isNull(token.expiresAt), gt(token.expiresAt, new Date()))))
        .orderBy(desc(token.createdAt));
    },

    async revokeMailSendKeys(organizationId: string, target: { id: string } | { domainId: string }, issuerId?: string) {
      const grant = personalAccessTokenGrant;
      const ids = db.select({ id: grant.tokenId }).from(grant).where(and(
        eq(grant.resourceType, "mail_sender"),
        "id" in target ? eq(grant.tokenId, target.id) : eq(grant.resourceId, target.domainId),
      ));
      const revoked = await db.update(personalAccessToken).set({ revokedAt: new Date() })
        .where(and(eq(personalAccessToken.organizationId, organizationId), isNull(personalAccessToken.revokedAt),
          issuerId === undefined ? undefined : eq(personalAccessToken.userId, issuerId),
          inArray(personalAccessToken.id, ids))).returning();
      return revoked.length > 0;
    },

    /**
     * List a user's MANUAL tokens (newest first). OAuth MCP client bindings
     * (`oauthClientId` set) are excluded — they're grant-holders, not
     * user-facing tokens. The `tokenHash` column is projected out at the query
     * level, so the secret hash never leaves the repo.
     */
    async listByUser(userId: string): Promise<PublicPersonalAccessToken[]> {
      return db.query.personalAccessToken.findMany({
        columns: { tokenHash: false },
        where: and(
          eq(personalAccessToken.userId, userId),
          isNull(personalAccessToken.oauthClientId),
        ),
        orderBy: [desc(personalAccessToken.createdAt)],
      });
    },

    /**
     * List a user's OAuth MCP client bindings (the "connected clients" the
     * settings UI shows). Only active bindings — a disconnected one is
     * hard-deleted. `tokenHash` is projected out (it's a synthetic sentinel
     * anyway, but the projection keeps the contract uniform).
     */
    async listOAuthBindings(userId: string): Promise<PublicPersonalAccessToken[]> {
      return db.query.personalAccessToken.findMany({
        columns: { tokenHash: false },
        where: and(
          eq(personalAccessToken.userId, userId),
          isNotNull(personalAccessToken.oauthClientId),
          isNull(personalAccessToken.revokedAt),
          or(isNull(personalAccessToken.expiresAt), gt(personalAccessToken.expiresAt, new Date())),
        ),
        orderBy: [desc(personalAccessToken.createdAt)],
      });
    },

    /**
     * Display names for a set of token ids. Used to label audit rows attributed
     * to `pat:<tokenId>` — a static-token MCP connection has no OAuth application
     * to read a name from, so the token's own name is the only label there is.
     *
     * Deliberately NOT user-scoped: the caller is reading rows in an org it holds
     * audit:read on, and a token used against that org is part of its history even
     * if it belongs to another member. Only the name is projected.
     */
    async listNamesByIds(ids: string[]): Promise<Array<{ id: string; name: string }>> {
      if (ids.length === 0) return [];
      return db
        .select({ id: personalAccessToken.id, name: personalAccessToken.name })
        .from(personalAccessToken)
        .where(inArray(personalAccessToken.id, ids));
    },

    /**
     * The grant-holder row for an OAuth MCP client binding, keyed by
     * (userId, oauthClientId). Revoked or expired bindings cannot authenticate.
     */
    async findOAuthBinding(userId: string, oauthClientId: string, includeInactive = false): Promise<PersonalAccessToken | null> {
      const row = await db.query.personalAccessToken.findFirst({
        where: and(
          eq(personalAccessToken.userId, userId),
          eq(personalAccessToken.oauthClientId, oauthClientId),
          // Honor revocation for parity with findActiveByHash / listOAuthBindings —
          // a revoked binding must NOT resolve, or a torn-down client keeps access.
          ...(includeInactive ? [] : [
            isNull(personalAccessToken.revokedAt),
            or(isNull(personalAccessToken.expiresAt), gt(personalAccessToken.expiresAt, new Date())),
          ]),
        ),
      });
      return row ?? null;
    },

    /**
     * Create-or-update the grant-holder for an OAuth MCP client binding AND replace
     * its resource grants, in one transaction.
     *
     * The two writes must not be separable. Done as upsert-then-delete-then-insert
     * across two awaits, a failure in the window leaves the binding `scoped: true`
     * holding ZERO grants — which is deny-all. At first consent that is merely a
     * client that never worked; on a re-scope it is a live agent that silently lost
     * all access mid-save. `oauth.repo.disconnectMcpClient` already spans both
     * tables for the same reason.
     *
     * `unrevoke` is deliberately a parameter rather than always-true: a fresh
     * consent IS a new authorization and should clear `revokedAt`, but an edit to an
     * existing binding must never resurrect one that was revoked out from under it.
     */
    async upsertOAuthBindingWithGrants(input: {
      userId: string;
      organizationId: string | null;
      oauthClientId: string;
      readOnly: boolean;
      scoped: boolean;
      unrevoke: boolean;
      expiresAt?: Date | null;
      grants: ReadonlyArray<{
        resourceType: ResourceType;
        resourceId: string;
        permissions: GrantPermission[];
        scope?: SourceAccessScope | null;
      }>;
    }): Promise<PersonalAccessToken> {
      return db.transaction(async (tx) => {
        if (!input.unrevoke) {
          const [binding] = await tx.update(personalAccessToken).set({
            readOnly: input.readOnly,
            scoped: input.scoped,
            expiresAt: input.expiresAt ?? null,
          }).where(and(
            eq(personalAccessToken.userId, input.userId),
            eq(personalAccessToken.oauthClientId, input.oauthClientId),
            input.organizationId === null ? isNull(personalAccessToken.organizationId) : eq(personalAccessToken.organizationId, input.organizationId),
            isNull(personalAccessToken.revokedAt),
            or(isNull(personalAccessToken.expiresAt), gt(personalAccessToken.expiresAt, new Date())),
          )).returning();
          if (!binding) throw new AppError("MCP client is not connected", 404, "MCP_CLIENT_NOT_CONNECTED");
          await tx.delete(personalAccessTokenGrant).where(eq(personalAccessTokenGrant.tokenId, binding.id));
          if (input.scoped) await insertPatGrants(tx, binding.id, input.grants);
          return binding;
        }
        const [row] = await tx
          .insert(personalAccessToken)
          .values({
            id: generateId("pat"),
            userId: input.userId,
            organizationId: input.organizationId,
            oauthClientId: input.oauthClientId,
            name: `MCP client ${input.oauthClientId}`,
            // Binding rows are never presented as a bearer — a random, unique,
            // non-guessable hash keeps the unique constraint happy and can never
            // collide with a real token's SHA-256 hash.
            tokenPrefix: "mcp-oauth",
            tokenHash: `oauth-binding:${generateId("patbind")}`,
            readOnly: input.readOnly,
            scoped: input.scoped,
            expiresAt: input.expiresAt ?? null,
          })
          .onConflictDoUpdate({
            target: [personalAccessToken.userId, personalAccessToken.oauthClientId],
            set: {
              organizationId: input.organizationId,
              readOnly: input.readOnly,
              scoped: input.scoped,
              expiresAt: input.expiresAt ?? null,
              ...(input.unrevoke ? { revokedAt: null } : {}),
            },
          })
          .returning();
        const binding = row!;

        // Wholesale replacement: re-authorizing overwrites. The binding id is stable
        // across the upsert, so issued OAuth tokens keep resolving to it.
        await tx
          .delete(personalAccessTokenGrant)
          .where(eq(personalAccessTokenGrant.tokenId, binding.id));

        if (input.scoped) await insertPatGrants(tx, binding.id, input.grants);

        return binding;
      });
    },

    /** Revoke one of the user's own tokens. Returns false if not found/already revoked. */
    async revoke(id: string, userId: string): Promise<boolean> {
      const rows = await db
        .update(personalAccessToken)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(personalAccessToken.id, id),
            eq(personalAccessToken.userId, userId),
            isNull(personalAccessToken.revokedAt),
            // Only manual PATs. An OAuth-binding row is a personal_access_token
            // too, but tearing it down must go through disconnectMcpClient
            // (deletes the better-auth token + consent + binding + grants atomically);
            // soft-revoking it here would leave the token live but the client hidden.
            isNull(personalAccessToken.oauthClientId),
          ),
        )
        .returning();
      return rows.length > 0;
    },

    /**
     * Best-effort usage stamp (called on each authenticated request).
     *
     * The counter rides along in the same UPDATE — it is the same row and the same
     * write, so "how many calls has this agent made" costs nothing on top of "when
     * did it last call". Incremented in SQL, not read-modify-write, so concurrent
     * requests from one agent don't lose counts.
     */
    async touchLastUsed(id: string): Promise<void> {
      await db
        .update(personalAccessToken)
        .set({ lastUsedAt: new Date(), useCount: sql`${personalAccessToken.useCount} + 1` })
        .where(eq(personalAccessToken.id, id));
    },
  };
}
