import { createHash, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { and, eq, gt, lte } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import type { SessionContext } from '../../lib/session';
import { mailboxId } from '../identity';

const pending = schema.notificationAuthorization;
const ttl = 10 * 60_000;
const hash = (state: string) => createHash('sha256').update(state).digest('hex');

export function pruneNotificationAuthorizations(now: number) {
  db.delete(pending).where(lte(pending.expiresAt, now)).run();
}

export type ChannelApproval<Config> = {
  id: string;
  config: Config;
  consume: (tx?: Pick<typeof db, 'delete'>) => void;
};

// Provider names and both payload schemas come from the server. The provider
// handles the external exchange. Webmail owns the one-time authorization.
export function defineNotificationAuthorization<Setup, Config>(
  provider: string,
  setup: z.ZodType<Setup>,
  configuration: z.ZodType<Config>,
) {
  const confirmation = z.object({ id: z.uuid(), config: configuration });

  function context(
    session: SessionContext,
    clientId: string,
    stateHash: string,
    phase: 'authorize' | 'review',
  ) {
    return JSON.stringify([
      'notification-authorization',
      provider,
      clientId,
      session.sessionId,
      mailboxId(session),
      stateHash,
      phase,
      session.password,
    ]);
  }

  const active = (session: SessionContext, phase: typeof pending.$inferSelect.phase) =>
    and(
      eq(pending.sessionId, session.sessionId),
      eq(pending.provider, provider),
      eq(pending.phase, phase),
      gt(pending.expiresAt, Date.now()),
    );

  function begin(session: SessionContext, clientId: string, input: Setup) {
    const state = randomBytes(32).toString('base64url');
    const stateHash = hash(state);
    const row = {
      sessionId: session.sessionId,
      provider,
      stateHash,
      phase: 'authorize' as const,
      payload: encryptSecret(JSON.stringify(input), context(session, clientId, stateHash, 'authorize')),
      expiresAt: Date.now() + ttl,
    };
    db.insert(pending)
      .values(row)
      .onConflictDoUpdate({
        target: [pending.sessionId, pending.provider],
        set: row,
      })
      .run();
    return state;
  }

  async function exchange(
    session: SessionContext,
    clientId: string,
    state: string,
    authorize: (input: Setup) => Promise<Config | null>,
  ) {
    if (!/^[\w-]{43}$/.test(state)) return false;
    const stateHash = hash(state);
    const attempt = eq(pending.stateHash, stateHash);
    // Claim before making network calls. A newer attempt or sign-out invalidates
    // this claim, so a late provider response can never restore an old setup.
    const row = db
      .update(pending)
      .set({ phase: 'exchange' })
      .where(and(active(session, 'authorize'), attempt))
      .returning()
      .get();
    if (!row) return false;

    const claimed = () => and(active(session, 'exchange'), attempt);
    try {
      const data = decryptSecret(row.payload, context(session, clientId, stateHash, 'authorize'));
      const config = await authorize(setup.parse(JSON.parse(data)));
      if (config !== null) {
        const payload = encryptSecret(
          JSON.stringify({ id: crypto.randomUUID(), config }),
          context(session, clientId, stateHash, 'review'),
        );
        return !!db
          .update(pending)
          .set({ phase: 'review', payload, expiresAt: Date.now() + ttl })
          .where(claimed())
          .returning({ id: pending.sessionId })
          .get();
      }
    } catch {
      // Treat provider errors as a denied exchange without exposing the response.
    }
    db.delete(pending).where(claimed()).run();
    return false;
  }

  function review(session: SessionContext, clientId: string): ChannelApproval<Config> | undefined {
    const row = db.select().from(pending).where(active(session, 'review')).get();
    if (!row) return;
    try {
      const data = decryptSecret(row.payload, context(session, clientId, row.stateHash, 'review'));
      const { id, config } = confirmation.parse(JSON.parse(data));
      return {
        id,
        config,
        consume(tx = db) {
          const consumed = tx
            .delete(pending)
            .where(and(active(session, 'review'), eq(pending.stateHash, row.stateHash)))
            .returning({ id: pending.sessionId })
            .get();
          if (!consumed)
            throw new TRPCError({ code: 'CONFLICT', message: 'Channel setup expired. Connect again.' });
        },
      };
    } catch {
      // The mailbox credentials or application changed. Start over.
      return;
    }
  }

  return { begin, exchange, review };
}
