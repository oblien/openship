import { createHash, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import { db, schema } from '../../db';
import { env } from '../../env';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { getSession, type SessionContext } from '../../lib/session';
import { readActiveSessionId } from '../../lib/session-cookies';
import { mailIssuer } from '../agent-origin';
import { mailboxId } from '../identity';
import { connect, preferences } from './channels';
import { authorizeHubSpot, hubspot, hubspotOptions, publicHubSpot, scopes } from './hubspot';

export const hubspotCallbackPath = '/auth/hubspot/callback';
const settings = '/settings/notifications';
const pending = schema.hubspotAuthorization;
const ttl = 10 * 60_000;
export const hubspotSetup = z.object({ preferences, options: hubspotOptions });
const confirmation = z.object({ id: z.uuid(), preferences, destination: hubspot });

function app(c: Context | null) {
  const issuer = c && env.MAIL_PUBLIC_URL && mailIssuer(c);
  const clientId = env.MAIL_HUBSPOT_CLIENT_ID;
  if (issuer && clientId && env.MAIL_HUBSPOT_CLIENT_SECRET)
    return { clientId, redirect: issuer + hubspotCallbackPath };
}

function context(session: SessionContext, clientId: string, state: string | null) {
  return [
    'hubspot',
    clientId,
    session.sessionId,
    mailboxId(session),
    state ?? 'confirm',
    session.password,
  ].join('/');
}
const hash = (state: string) => createHash('sha256').update(state).digest('hex');
const active = (session: SessionContext) =>
  and(eq(pending.sessionId, session.sessionId), gt(pending.expiresAt, Date.now()));

export function beginHubSpot(
  c: Context | null,
  session: SessionContext,
  setup: z.infer<typeof hubspotSetup>,
) {
  const config = app(c);
  if (!config) throw new TRPCError({ code: 'FORBIDDEN', message: 'HubSpot is unavailable.' });
  const state = randomBytes(32).toString('base64url');
  const stateHash = hash(state);
  const row = {
    sessionId: session.sessionId,
    stateHash,
    payload: encryptSecret(JSON.stringify(setup), context(session, config.clientId, stateHash)),
    expiresAt: Date.now() + ttl,
  };
  db.insert(pending).values(row).onConflictDoUpdate({ target: pending.sessionId, set: row }).run();
  const url = new URL('https://app.hubspot.com/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirect,
    scope: scopes(setup.options).join(' '),
    state,
  }).toString();
  return { url: url.href };
}

export async function hubspotCallback(c: Context) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  const fail = () => c.redirect(settings + '?hubspot=failed', 303);
  try {
    const config = app(c);
    const state = c.req.query('state');
    if (!config || !state || !/^[\w-]{43}$/.test(state)) return fail();
    const sid = await readActiveSessionId(c);
    const session = sid && (await getSession(sid));
    if (!session) return fail();
    const stateHash = hash(state);
    // Atomically consume before exchanging even when the user declined.
    const row = db
      .delete(pending)
      .where(and(active(session), eq(pending.stateHash, stateHash)))
      .returning()
      .get();
    if (!row) return fail();
    const code = c.req.query('code');
    if (!code || code.length > 2048 || c.req.query('error')) return fail();
    const setup = hubspotSetup.parse(
      JSON.parse(decryptSecret(row.payload, context(session, config.clientId, stateHash))),
    );
    const destination = await authorizeHubSpot(config.clientId, code, config.redirect, setup.options);
    const payload = encryptSecret(
      JSON.stringify({
        id: crypto.randomUUID(),
        preferences: setup.preferences,
        destination,
      }),
      context(session, config.clientId, null),
    );
    // A second setup or sign-out during the exchange invalidates this attempt.
    const inserted = db
      .insert(pending)
      .values({ sessionId: session.sessionId, payload, expiresAt: Date.now() + ttl })
      .onConflictDoNothing()
      .returning({ sessionId: pending.sessionId })
      .get();
    return inserted ? c.redirect(settings, 303) : fail();
  } catch {
    // Never redirect with (or log) a provider error, code or token.
    return fail();
  }
}

function review(c: Context | null, session: SessionContext) {
  const config = app(c);
  if (!config) return;
  const row = db
    .select()
    .from(pending)
    .where(and(active(session), isNull(pending.stateHash)))
    .get();
  if (!row) return;
  try {
    const data = confirmation.parse(
      JSON.parse(decryptSecret(row.payload, context(session, config.clientId, null))),
    );
    if (data.destination.clientId === config.clientId) return { ...data, payload: row.payload };
  } catch {
    // Re-authenticated mailbox or changed application. Start over.
  }
}

export function hubspotStatus(c: Context | null, session: SessionContext) {
  const draft = review(c, session);
  return {
    hubspotAvailable: !!app(c),
    pendingHubSpot: draft && {
      id: draft.id,
      preferences: draft.preferences,
      ...publicHubSpot(draft.destination),
    },
  };
}

export async function finishHubSpot(c: Context | null, session: SessionContext, id: string, enable: boolean) {
  const draft = review(c, session);
  if (
    !draft ||
    draft.id !== id ||
    !db
      .delete(pending)
      .where(and(active(session), eq(pending.payload, draft.payload)))
      .returning({ id: pending.sessionId })
      .get()
  )
    throw new TRPCError({ code: 'CONFLICT', message: 'HubSpot setup expired. Connect again.' });
  if (enable) await connect(session, { preferences: draft.preferences, destination: draft.destination });
}
