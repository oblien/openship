import { TRPCError } from '@trpc/server';
import type { Context } from 'hono';
import { z } from 'zod';
import { env } from '../../env';
import { getSession, type SessionContext } from '../../lib/session';
import { readActiveSessionId } from '../../lib/session-cookies';
import { mailIssuer } from '../agent-origin';
import { defineNotificationAuthorization } from './authorization';
import { connect, preferences } from './channels';
import { authorizeHubSpot, hubspot, hubspotOptions, publicHubSpot, scopes } from './hubspot';

export const hubspotCallbackPath = '/auth/hubspot/callback';
const settings = '/settings/notifications';
export const hubspotSetup = z.object({ preferences, options: hubspotOptions });
const authorization = defineNotificationAuthorization(
  'hubspot',
  hubspotSetup,
  z.object({ preferences, destination: hubspot }),
);

function app(c: Context | null) {
  const issuer = c && env.MAIL_PUBLIC_URL && mailIssuer(c);
  const clientId = env.MAIL_HUBSPOT_CLIENT_ID;
  if (issuer && clientId && env.MAIL_HUBSPOT_CLIENT_SECRET)
    return { clientId, redirect: issuer + hubspotCallbackPath };
}

export function beginHubSpot(
  c: Context | null,
  session: SessionContext,
  setup: z.infer<typeof hubspotSetup>,
) {
  const config = app(c);
  if (!config) throw new TRPCError({ code: 'FORBIDDEN', message: 'HubSpot is unavailable.' });
  const url = new URL('https://app.hubspot.com/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirect,
    scope: scopes(setup.options).join(' '),
    state: authorization.begin(session, config.clientId, setup),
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
    if (!config || !state) return fail();
    const sid = await readActiveSessionId(c);
    const session = sid && (await getSession(sid));
    if (!session) return fail();
    const approved = await authorization.exchange(session, config.clientId, state, async (setup) => {
      const code = c.req.query('code');
      if (!code || code.length > 2048 || c.req.query('error')) return null;
      const destination = await authorizeHubSpot(config.clientId, code, config.redirect, setup.options);
      return { preferences: setup.preferences, destination };
    });
    return approved ? c.redirect(settings, 303) : fail();
  } catch {
    // Never redirect with (or log) a provider error, code or token.
    return fail();
  }
}

export function hubspotStatus(c: Context | null, session: SessionContext) {
  const config = app(c);
  const draft = config && authorization.review(session, config.clientId);
  return {
    hubspotAvailable: !!config,
    pendingHubSpot: draft && {
      id: draft.id,
      preferences: draft.config.preferences,
      ...publicHubSpot(draft.config.destination),
    },
  };
}

export async function finishHubSpot(c: Context | null, session: SessionContext, id: string, enable: boolean) {
  const config = app(c);
  const draft = config && authorization.review(session, config.clientId);
  if (!draft || draft.id !== id)
    throw new TRPCError({ code: 'CONFLICT', message: 'HubSpot setup expired. Connect again.' });
  if (enable) await connect(session, draft);
  else draft.consume();
}
