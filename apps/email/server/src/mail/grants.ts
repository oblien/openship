import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { db, schema } from "../db";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import { mailboxCredentials, mailboxId, type MailboxCredentials } from "./identity";
import { mailHostingPlacement } from "./sending-settings";
import { assistantTarget } from "./assistant-targets";
import { hasMailboxProvider } from "./assistant-connection-store";
import { mailboxAssistantPermitted, usesEmbeddedAssistant } from "./assistant-hosting";
import { pauseAgentNewsletters } from "./newsletters/queue";
import { mailPermissions } from "../lib/mail-permissions";

export const mailScope = z.enum(mailPermissions.map(({ scope }) => scope));
export type MailScope = z.infer<typeof mailScope>;
export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const grantContext = (id: string, mailbox: string) => `mail-grant:${mailbox}:${id}`;

export const agentScopes = z
  .array(mailScope)
  .min(1)
  .max(mailScope.options.length)
  .refine((scopes) => new Set(scopes).size === scopes.length, "Choose each permission once.")
  .refine(
    (scopes) =>
      !scopes.some((s) => s.startsWith("mail:newsletter-")) || scopes.includes("mail:newsletters"),
    "Newsletter changes require access to view campaigns and subscribers.",
  )
  .refine(
    (scopes) => !scopes.includes("mail:attachments") || scopes.includes("mail:read"),
    "Attachments require read access.",
  );
export const grantDays = z.number().int().min(1).max(90).default(30);
export const agentName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{C}]+$/u);

const newAgent = z.object({
  name: agentName,
  scopes: agentScopes,
  expiresInDays: grantDays,
  // A malformed replacement must never fall back to creating a second grant.
  replace: z.never().optional(),
});
const replacement = z.object({
  replace: z.object({ id: z.uuid(), previousScopes: agentScopes }),
  scopes: agentScopes,
});
export const agentTokenInput = z.union([newAgent, replacement]);

// Only Webmail itself can create Assistant or browser-bound grants.
type GrantInput = z.infer<typeof newAgent> & {
  internal?: boolean;
  parentId?: string;
  browserGrant?: { id: string; binding: NonNullable<typeof schema.mailGrant.$inferSelect.oauth> };
};

export function newMailToken() {
  return "osm_" + randomBytes(32).toString("base64url");
}

export function createGrant(
  mailbox: MailboxCredentials,
  input: GrantInput | z.infer<typeof replacement>,
) {
  if (input.replace) {
    const { id, previousScopes } = input.replace;
    const token = newMailToken();
    updateAgentScopes(mailboxId(mailbox), id, input.scopes, {
      previousScopes,
      hash: tokenHash(token),
    });
    return { id, token };
  }
  return db.transaction(() => issueGrant(mailbox, input), { behavior: "immediate" });
}

function issueGrant(mailbox: MailboxCredentials, input: GrantInput) {
  const id = input.browserGrant?.id ?? randomUUID();
  const token = newMailToken();
  const owner = mailboxId(mailbox);
  const now = Date.now();
  if (input.parentId) {
    const parent = liveGrant(input.parentId, owner);
    if (
      !parent ||
      parent.parentId ||
      input.scopes.some((scope) => !parent.scopes.includes(scope))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "The parent connection does not grant these permissions.",
      });
    }
  }
  const count = db
    .select({ value: sql<number>`count(*)` })
    .from(schema.mailGrant)
    .where(
      and(
        eq(schema.mailGrant.mailboxId, owner),
        isNull(schema.mailGrant.revokedAt),
        gt(schema.mailGrant.expiresAt, now),
      ),
    )
    .get()!.value;
  if (count >= 20)
    throw new TRPCError({ code: "CONFLICT", message: "Revoke an unused agent connection first." });
  db.insert(schema.mailGrant)
    .values({
      id,
      mailboxId: owner,
      oauth: input.browserGrant?.binding,
      name: input.name,
      tokenHash: tokenHash(token),
      scopes: [...new Set(input.scopes)],
      createdAt: now,
      internal: input.internal ?? false,
      parentId: input.parentId,
      expiresAt: now + input.expiresInDays * 86_400_000,
      credentials: encryptSecret(
        JSON.stringify(mailboxCredentials(mailbox)),
        grantContext(id, owner),
      ),
    })
    .run();
  return { id, token };
}

export function liveGrant(id: string, owner: string, scope?: MailScope) {
  const row = db
    .select()
    .from(schema.mailGrant)
    .where(and(eq(schema.mailGrant.id, id), eq(schema.mailGrant.mailboxId, owner)))
    .get();
  if (
    !row ||
    row.revokedAt ||
    row.expiresAt <= Date.now() ||
    !row.credentials ||
    (scope && !row.scopes.includes(scope))
  )
    return null;
  if (row.internal) {
    const placement = mailHostingPlacement();
    if (placement === "standard") return null;
    const mailbox: MailboxCredentials = JSON.parse(
      decryptSecret(row.credentials, grantContext(id, owner)),
    );
    if (!mailboxAssistantPermitted(mailbox, placement)) return null;
    if (usesEmbeddedAssistant(placement)) {
      const consent = db
        .select({ grant: schema.mailAssistant.consentGrant, enabled: schema.mailAssistant.enabled })
        .from(schema.mailAssistant)
        .where(eq(schema.mailAssistant.mailboxId, owner))
        .get();
      if (
        !consent?.enabled ||
        consent.grant !== (row.parentId ?? row.id) ||
        !hasMailboxProvider(owner) ||
        !assistantTarget(owner, placement)
      )
        return null;
    }
  }
  if (row.parentId) {
    const parent = db
      .select()
      .from(schema.mailGrant)
      .where(and(eq(schema.mailGrant.id, row.parentId), eq(schema.mailGrant.mailboxId, owner)))
      .get();
    if (
      !parent ||
      parent.parentId ||
      parent.revokedAt ||
      !parent.credentials ||
      parent.expiresAt <= Date.now() ||
      (scope && !parent.scopes.includes(scope))
    )
      return null;
    // Discovery and multi-permission actions must use the same effective access as single checks.
    return { ...row, scopes: row.scopes.filter(item => parent.scopes.includes(item)) };
  }
  return row;
}

/** Resolve again for every call. A transport session or a known id never authorizes mail access. */
export function authenticateGrant(token: string, scope?: MailScope, resource?: string) {
  if (!/^osm_[\w-]{43}$/.test(token)) return null;
  const hash = tokenHash(token);
  const found = db
    .select({ id: schema.mailGrant.id, mailboxId: schema.mailGrant.mailboxId })
    .from(schema.mailGrant)
    .where(eq(schema.mailGrant.tokenHash, hash))
    .get();
  const row = found && liveGrant(found.id, found.mailboxId, scope);
  // Another worker may have rotated the credential between the two reads.
  if (!row?.credentials || row.tokenHash !== hash) return null;
  if (row.oauth && (row.oauth.accessUntil <= Date.now() || resource !== row.oauth.resource))
    return null;
  // Native MCP accepts a short-lived child token. The durable consent remains server-side.
  if (row.internal && !row.parentId && usesEmbeddedAssistant()) return null;
  const mailbox = JSON.parse(
    decryptSecret(row.credentials, grantContext(row.id, row.mailboxId)),
  ) as MailboxCredentials;
  if (mailboxId(mailbox) !== row.mailboxId) return null;
  if (!row.internal && (!row.lastUsedAt || row.lastUsedAt < Date.now() - 60_000)) {
    db.update(schema.mailGrant)
      .set({ lastUsedAt: Date.now() })
      .where(eq(schema.mailGrant.tokenHash, hash))
      .run();
  }
  return { grant: row, mailbox };
}

export function listGrants(mailbox: MailboxCredentials) {
  return db
    .select({
      id: schema.mailGrant.id,
      name: schema.mailGrant.name,
      scopes: schema.mailGrant.scopes,
      createdAt: schema.mailGrant.createdAt,
      expiresAt: schema.mailGrant.expiresAt,
      revokedAt: schema.mailGrant.revokedAt,
      lastUsedAt: schema.mailGrant.lastUsedAt,
      browser: sql<boolean>`${schema.mailGrant.oauth} IS NOT NULL`.mapWith(Boolean),
    })
    .from(schema.mailGrant)
    .where(
      and(
        eq(schema.mailGrant.mailboxId, mailboxId(mailbox)),
        eq(schema.mailGrant.internal, false),
        isNull(schema.mailGrant.revokedAt),
        gt(schema.mailGrant.expiresAt, Date.now()),
      ),
    )
    .all();
}

/** A credential that has already been handed out may only lose permissions. */
export function manageAgent(mailbox: MailboxCredentials, id: string, scopes?: MailScope[]) {
  if (!scopes) return endGrant(mailboxId(mailbox), id, { externalOnly: true });
  return updateAgentScopes(mailboxId(mailbox), id, scopes);
}

function updateAgentScopes(
  owner: string,
  id: string,
  scopes: MailScope[],
  replacement?: { previousScopes: MailScope[]; hash: string },
) {
  return db.transaction(
    (tx) => {
      const row = liveGrant(id, owner);
      if (!row || row.internal || row.parentId)
        throw new TRPCError({ code: "NOT_FOUND", message: "Connection not found" });
      const addsAccess = scopes.some((scope) => !row.scopes.includes(scope));
      if (replacement) {
        if (row.oauth)
          throw new TRPCError({ code: "FORBIDDEN", message: "Sign in again from your MCP client." });
        if (
          !addsAccess ||
          replacement.previousScopes.length !== row.scopes.length ||
          replacement.previousScopes.some((scope) => !row.scopes.includes(scope))
        )
          throw new TRPCError({ code: "CONFLICT", message: "Access changed. Reopen this connection." });
      } else if (addsAccess) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Replace your token or sign in again to grant more access.",
        });
      }
      // Rotate the secret in the same write as the consent change. Keep expiry
      // and queued mail bound to the original connection.
      tx.update(schema.mailGrant)
        .set({ scopes, ...(replacement && { tokenHash: replacement.hash, lastUsedAt: null }) })
        .where(and(eq(schema.mailGrant.mailboxId, owner), eq(schema.mailGrant.id, id)))
        .run();
      if (row.scopes.includes("mail:newsletter-send") && !scopes.includes("mail:newsletter-send"))
        pauseAgentNewsletters(tx, owner, [id]);
      if (!scopes.includes("mail:send")) cancelAgentMail(owner, [id], false);
      if (!scopes.includes("mail:send-direct")) cancelAgentMail(owner, [id], true);
      return { ok: true };
    },
    { behavior: "immediate" },
  );
}

export function revokeGrant(mailbox: MailboxCredentials, id: string, ifPresent = false) {
  return endGrant(mailboxId(mailbox), id, { ifPresent });
}

export function endGrant(
  owner: string,
  id: string,
  { ifPresent, externalOnly }: { ifPresent?: boolean; externalOnly?: boolean } = {},
) {
  db.transaction((tx) => {
    const rows = tx
      .update(schema.mailGrant)
      .set({ revokedAt: Date.now(), credentials: null, oauth: null })
      .where(
        and(
          eq(schema.mailGrant.mailboxId, owner),
          externalOnly ? eq(schema.mailGrant.internal, false) : undefined,
          or(eq(schema.mailGrant.id, id), eq(schema.mailGrant.parentId, id)),
        ),
      )
      .returning({ id: schema.mailGrant.id })
      .all();
    if (!rows.some((row) => row.id === id)) {
      if (ifPresent) return;
      throw new TRPCError({ code: "NOT_FOUND", message: "Connection not found" });
    }
    const ids = rows.map((row) => row.id);
    cancelAgentMail(owner, ids);
    pauseAgentNewsletters(tx, owner, ids);
  });
  return { ok: true };
}

function cancelAgentMail(owner: string, ids: string[], direct?: boolean) {
  db.update(schema.mailJob)
    .set({
      state: "cancelled",
      credentials: null,
      updatedAt: Date.now(),
      revision: sql`${schema.mailJob.revision} + 1`,
    })
    .where(
      and(
        eq(schema.mailJob.mailboxId, owner),
        inArray(schema.mailJob.grantId, ids),
        direct === undefined ? undefined : eq(schema.mailJob.directSend, direct),
        inArray(schema.mailJob.state, ["approval", "pending"]),
      ),
    )
    .run();
}

export function purgeExpiredGrants() {
  const rows = db
    .select()
    .from(schema.mailGrant)
    .where(and(isNull(schema.mailGrant.revokedAt), lte(schema.mailGrant.expiresAt, Date.now())))
    .all();
  for (const row of rows) {
    endGrant(row.mailboxId, row.id);
  }
  db.delete(schema.mailGrant)
    .where(
      and(
        eq(schema.mailGrant.internal, true),
        lte(schema.mailGrant.expiresAt, Date.now() - 86_400_000),
      ),
    )
    .run();
}
