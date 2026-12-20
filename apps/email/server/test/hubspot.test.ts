import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import { Context, Hono } from 'hono';
import { setSignedCookie } from 'hono/cookie';
import type { ImapFlow } from 'imapflow';
import { buildContext } from '../src/ctx';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { sessionCookieKey } from '../src/lib/crypto';
import * as imap from '../src/lib/imap';
import { deleteSession, getSession, saveSession, type SessionContext } from '../src/lib/session';
import { composeRfc822 } from '../src/lib/smtp';
import { createGrant, type MailScope } from '../src/mail/grants';
import { toolCaller } from './fixtures/mail-mcp';
import { mailboxId } from '../src/mail/identity';
import { channels, readConfig, sealConfig } from '../src/mail/notifications/channels';
import { hubspotCallback, hubspotCallbackPath } from '../src/mail/notifications/hubspot-oauth';
import { runNotificationPass } from '../src/mail/notifications/worker';
import { notificationsRouter } from '../src/trpc/routes/notifications';

const original = { ...env };
const origin = 'https://mail.example.test';
const app = new Hono().get(hubspotCallbackPath, hubspotCallback);
const auth = '/oauth/v3/token';
const crm = '/crm/v3/objects/';
const email = crm + 'emails';
const contact = 'sender@example.org';
const defaults = {
  createContacts: true,
  logIncoming: true,
  logReplies: false,
  tickets: false,
  includeSubject: false,
  includeBody: false,
  includeAttachments: false,
};
const row = () => db.select().from(channels).get()!;
const pending = () => db.select().from(schema.notificationAuthorization).get();
const now = () => Date.now() + 65_000;
const result = (id: string) => Response.json({ id });
const sessions: SessionContext[] = [];
let session: SessionContext;
let owner: string;
let inbox: number;
let sent: number;
let bodyReads: number;
let contactExists: boolean;
let scopes: string[];
let calls: { path: string; body: unknown; bearer: string | null }[];
let respond: ((path: string) => Response | undefined) | undefined;
let onOpen: (() => Promise<void>) | undefined;
let onRead: (() => Promise<void>) | undefined;
function caller(user: SessionContext | null = session, host = origin) {
  return notificationsRouter.createCaller(buildContext(user, new Context(new Request(host + '/api/trpc'))));
}
async function signIn() {
  const { id } = await saveSession({
    email: crypto.randomUUID() + '@example.test',
    password: 'mail-password',
    imapHost: 'mail.example.test',
    imapPort: 993,
    smtpHost: 'mail.example.test',
    smtpPort: 587,
  });
  const user = (await getSession(id))!;
  sessions.push(user);
  return user;
}
async function begin(options = {}, filters = {}) {
  const { url } = await caller().beginHubSpot({
    mailboxId: owner,
    preferences: { label: 'Support', ...filters },
    options: { ...defaults, ...options },
  });
  const parsed = new URL(url);
  expect(parsed.origin + parsed.pathname).toBe('https://app.hubspot.com/oauth/authorize');
  expect(parsed.searchParams.get('redirect_uri')).toBe(origin + hubspotCallbackPath);
  expect(url).not.toContain('app-secret');
  scopes = parsed.searchParams.get('scope')!.split(' ');
  return parsed.searchParams.get('state')!;
}
async function callback(state: string, user = session, host = origin) {
  const c = new Context(new Request(origin));
  const name = env.SESSION_COOKIE_NAME;
  await setSignedCookie(c, name, user.sessionId, sessionCookieKey(name));
  const cookie = c.res.headers.get('set-cookie')!.split(';')[0]!;
  return app.request(host + hubspotCallbackPath + '?code=code-fixture&state=' + state, {
    headers: { cookie },
  });
}
async function enable(options = {}, filters = {}) {
  const response = await callback(await begin(options, filters));
  expect(response.headers.get('location')).toBe('/settings/notifications');
  const draft = (await caller().list()).pendingHubSpot!;
  await caller().finishHubSpot({ mailboxId: owner, id: draft.id, enable: true });
}
beforeEach(async () => {
  Object.assign(env, {
    DEFAULT_IMAP_HOST: 'mail.example.test',
    sendingAdminToken: undefined,
    MAIL_PUBLIC_URL: origin,
    MAIL_HUBSPOT_CLIENT_ID: 'app-id',
    MAIL_HUBSPOT_CLIENT_SECRET: 'app-secret',
  });
  session = await signIn();
  owner = mailboxId(session);
  inbox = 20;
  sent = 50;
  bodyReads = 0;
  contactExists = false;
  calls = [];
  respond = undefined;
  onOpen = undefined;
  onRead = undefined;
  spyOn(imap, 'withImap').mockImplementation(async (_auth, run) => {
    let inbound = true;
    return run({
      mailboxOpen: async (name: string) => {
        await onOpen?.();
        inbound = name === 'INBOX';
        return { uidNext: inbound ? inbox : sent, uidValidity: inbound ? 1n : 2n };
      },
      fetchAll: async (range: string) => {
        await onRead?.();
        return [Number(range.split(':')[0])].map((uid) => ({
          uid,
          internalDate: new Date(100000),
          envelope: {
            from: [{ address: inbound ? contact : session.email }],
            to: [{ address: inbound ? session.email : contact }, { address: 'other@example.org' }],
            cc: [{ address: 'cc@example.org' }],
            bcc: [{ address: 'hidden@example.org' }],
            subject: 'Private subject',
            inReplyTo: !inbound && uid !== 50 ? '<thread@example.org>' : undefined,
          },
        }));
      },
      fetchOne: async (uid: number) => {
        bodyReads++;
        return {
          uid,
          source: await composeRfc822({
            from: contact,
            to: [session.email],
            cc: ['cc@example.org'],
            subject: 'Private subject',
            text: 'Private body',
            attachments: [
              { filename: 'file.txt', content: Buffer.from('hello') },
              {
                filename: 'inline.png',
                cid: 'logo',
                contentDisposition: 'inline',
                content: Buffer.from('private'),
              },
            ],
          }),
        };
      },
    } as unknown as ImapFlow);
  });
  spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const expected = url.pathname === auth ? 'https://api.hubspot.com' : 'https://api.hubapi.com';
    if (url.origin !== expected || init?.redirect !== 'error') throw new Error('Unexpected URL');
    const path = url.pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ path, body, bearer: new Headers(init.headers).get('authorization') });
    const custom = respond?.(path);
    if (custom) return custom;
    if (path === auth)
      return Response.json({
        access_token: body.get('grant_type') === 'refresh_token' ? 'next-secret' : 'access-secret',
        refresh_token: 'refresh-secret',
        expires_in: 1800,
        scopes,
        hub_id: 123,
      });
    if (path === '/crm/v3/pipelines/tickets')
      return Response.json({
        results: [
          {
            id: '0',
            label: 'Support',
            stages: [{ id: '1', label: 'New', metadata: { ticketState: 'OPEN' } }],
          },
        ],
      });
    if (path.startsWith(crm + 'contacts/'))
      return contactExists ? result('1') : new Response(null, { status: 404 });
    if (path === crm + 'contacts') {
      contactExists = true;
      return result('1');
    }
    if (path === '/files/v3/files') return result('7');
    if (path === crm + 'tickets') return result('8');
    if (path === email) return result('9');
    throw new Error('Unexpected path');
  });
});
afterEach(async () => {
  mock.restore();
  for (const user of sessions.splice(0)) await deleteSession(user.sessionId);
  db.delete(channels).run();
  db.delete(schema.mailGrant).run();
  Object.assign(env, original);
});

it('binds OAuth to a signed-in mailbox, callback host and one-use state, with explicit consent', async () => {
  const other = await signIn();
  const state = await begin();
  expect(scopes).toEqual(['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write']);
  expect(JSON.stringify(pending())).not.toContain(state);
  for (const response of [
    await callback(state, other),
    await callback(state, session, 'https://other.example.test'),
  ])
    expect(response.headers.get('location')).toBe('/settings/notifications?hubspot=failed');
  expect(calls).toHaveLength(0);
  const approved = await callback(state);
  expect(approved.headers.get('cache-control')).toBe('no-store');
  expect(approved.headers.get('location')).toBe('/settings/notifications');
  expect((await callback(state)).headers.get('location')).toContain('failed');
  expect(calls).toHaveLength(1);
  expect(row()).toBeUndefined();
  const view = await caller().list();
  const draft = view.pendingHubSpot!;
  expect(draft.account).toBe('123');
  expect(JSON.stringify(view)).not.toContain('secret');
  expect(pending()?.payload.toString()).not.toContain('secret');
  expect((await caller(other).list()).pendingHubSpot).toBeUndefined();
  const finish = { mailboxId: owner, id: draft.id, enable: true };
  await expect(caller(other).finishHubSpot(finish)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(caller(other).finishHubSpot({ ...finish, mailboxId: mailboxId(other) })).rejects.toMatchObject(
    { code: 'CONFLICT' },
  );
  await caller().finishHubSpot(finish);
  await expect(caller().finishHubSpot(finish)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(row().config.toString()).not.toContain('secret');
  expect(JSON.stringify(await caller().list())).not.toContain('secret');
  await expect(enable()).rejects.toMatchObject({ code: 'CONFLICT' });
});

it('rejects injected credentials, disabled apps, insufficient scopes and expired or cancelled grants', async () => {
  await expect(
    caller().connect({
      mailboxId: owner,
      preferences: { label: 'Unsafe' },
      destination: { kind: 'hubspot' } as never,
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  const stale = await begin();
  db.update(schema.notificationAuthorization).set({ expiresAt: 1 }).run();
  expect((await callback(stale)).headers.get('location')).toContain('failed');
  expect(calls).toHaveLength(0);
  const missing = await begin({ tickets: true });
  scopes = scopes.filter((s) => s !== 'tickets');
  expect((await callback(missing)).headers.get('location')).toContain('failed');
  await callback(await begin());
  await caller().finishHubSpot({
    mailboxId: owner,
    id: (await caller().list()).pendingHubSpot!.id,
    enable: false,
  });
  expect(row()).toBeUndefined();
  expect(pending()).toBeUndefined();
  env.MAIL_HUBSPOT_CLIENT_SECRET = undefined;
  expect((await caller().list()).hubspotAvailable).toBe(false);
  await expect(begin()).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('keeps approval after a failed mailbox check and allows only one activation', async () => {
  await callback(await begin());
  const draft = (await caller().list()).pendingHubSpot!;
  const finish = { mailboxId: owner, id: draft.id, enable: true };
  onOpen = async () => {
    throw new Error('IMAP temporarily unavailable');
  };
  await expect(caller().finishHubSpot(finish)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(row()).toBeUndefined();
  expect((await caller().list()).pendingHubSpot?.id).toBe(draft.id);
  onOpen = undefined;
  const attempts = await Promise.allSettled([caller().finishHubSpot(finish), caller().finishHubSpot(finish)]);
  expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect((await caller().list()).channels).toHaveLength(1);
  expect(pending()).toBeUndefined();
  expect(calls.filter((call) => call.path === auth)).toHaveLength(1);
});

it('cannot activate if the owner signs out during the mailbox check', async () => {
  await callback(await begin());
  const draft = (await caller().list()).pendingHubSpot!;
  onOpen = () => deleteSession(session.sessionId);
  await expect(
    caller().finishHubSpot({ mailboxId: owner, id: draft.id, enable: true }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(pending()).toBeUndefined();
  expect(row()).toBeUndefined();
});

it('requires matching read and attachment access to resume or broaden HubSpot sync through MCP', async () => {
  await enable({ includeAttachments: true });
  const id = row().id;
  await caller().manage({ mailboxId: owner, id, change: { action: 'pause' } });
  const agent = (...scopes: MailScope[]) =>
    toolCaller(
      createGrant(session, {
        name: 'CRM',
        scopes: ['mail:notifications', ...scopes],
        expiresInDays: 1,
      }).token,
      origin,
    );
  const tool = 'mail_manage_notification_channel';
  const resume = { id, change: { action: 'resume' } };
  const edit = { id, change: { action: 'edit', preferences: { label: 'New' } } };
  await expect(agent()(tool, edit)).rejects.toThrow('permission');
  await expect(agent('mail:read')(tool, resume)).rejects.toThrow('permission');
  expect(row().credentials).toBeNull();
  const full = agent('mail:read', 'mail:attachments');
  await full(tool, edit);
  await full(tool, resume);
  expect(row().credentials).not.toBeNull();
  const { channels: connected } = await full('mail_list_notification_channels');
  expect(connected[0].preferences.label).toBe('New');
  expect(connected[0].hubspot.tokens).toBeUndefined();
});

it('logs only new mail and approved metadata after sign-out, without reading bodies or other recipients', async () => {
  await enable();
  await deleteSession(session.sessionId);
  await runNotificationPass(now());
  expect(calls).toHaveLength(1);
  inbox++;
  await runNotificationPass(row().nextAt!);
  expect(calls.find((c) => c.path === crm + 'contacts')?.body).toEqual({ properties: { email: contact } });
  const activity = calls.find((c) => c.path === email)!;
  expect(activity.body).toMatchObject({
    properties: {
      hs_timestamp: '100000',
      hs_email_direction: 'INCOMING_EMAIL',
      hs_email_subject: 'Incoming email',
      hs_email_headers: JSON.stringify({ from: { email: contact }, to: [{ email: session.email }] }),
    },
    associations: [{ to: { id: '1' }, types: [{ associationTypeId: 198 }] }],
  });
  expect(JSON.stringify(activity.body)).not.toMatch(/Private|cc@|hidden@|other@/);
  expect(bodyReads).toBe(0);
  await runNotificationPass(row().nextAt!);
  expect(calls.filter((c) => c.path === email)).toHaveLength(1);
});

it('respects both filters and skips missing contacts when creation is disabled', async () => {
  await enable({ createContacts: false }, { sender: 'someone@example.org' });
  inbox++;
  await runNotificationPass(now());
  expect(calls).toHaveLength(1);
  await caller().manage({
    mailboxId: owner,
    id: row().id,
    change: { action: 'edit', preferences: { label: 'Support', sender: contact, subject: 'private' } },
  });
  inbox++;
  await runNotificationPass(row().nextAt!);
  expect(calls).toHaveLength(2);
  expect(row().nextUid).toBe(inbox);
  expect(calls.some((c) => c.path === email)).toBe(false);
});

it('checkpoints optional private uploads and tickets across rate limiting without duplicating records', async () => {
  await enable({ tickets: true, includeAttachments: true, includeSubject: true, includeBody: true });
  expect(scopes).toContain('tickets');
  expect(scopes).toContain('files');
  respond = (path) => (path === email ? new Response(null, { status: 429 }) : undefined);
  inbox++;
  await Promise.all([runNotificationPass(now()), runNotificationPass(now())]);
  expect(row().issue).toBe('delivery');
  expect(row().nextUid).toBe(20);
  const upload = calls.find((c) => c.path === '/files/v3/files')?.body as FormData;
  expect(upload.get('options')).toBe('{"access":"PRIVATE"}');
  expect((upload.get('file') as File).name).toBe('file.txt');
  expect(calls.find((c) => c.path === crm + 'tickets')?.body).toMatchObject({
    properties: { subject: 'Private subject', hs_pipeline: '0', hs_pipeline_stage: '1' },
    associations: [{ types: [{ associationTypeId: 16 }] }],
  });
  respond = undefined;
  await runNotificationPass(row().nextAt!);
  expect(row().issue).toBeNull();
  expect(row().nextUid).toBe(21);
  expect(calls.filter((c) => c.path === crm + 'tickets')).toHaveLength(1);
  expect(calls.filter((c) => c.path === '/files/v3/files')).toHaveLength(1);
  expect(calls.filter((c) => c.path === email)).toHaveLength(2);
  expect(calls.at(-1)?.body).toMatchObject({
    properties: { hs_email_text: expect.stringContaining('Private body'), hs_attachment_ids: '7' },
    associations: [{ to: { id: '1' } }, { to: { id: '8' }, types: [{ associationTypeId: 224 }] }],
  });
});

it('only logs outgoing replies when enabled and refreshes credentials once after a 401', async () => {
  await enable({ logReplies: true, logIncoming: false });
  inbox++;
  sent++;
  await runNotificationPass(now());
  expect(calls).toHaveLength(1);
  sent++;
  let rejected = false;
  respond = (path) => {
    if (path === email && !rejected) {
      rejected = true;
      return new Response(null, { status: 401 });
    }
  };
  await runNotificationPass(row().nextAt!);
  expect(calls.filter((c) => c.path === auth)).toHaveLength(2);
  expect(calls.at(-1)?.bearer).toBe('Bearer next-secret');
  expect(calls.at(-1)?.body).toMatchObject({ properties: { hs_email_direction: 'EMAIL' } });
  expect(row().nextUid).toBe(20);
  const target = readConfig(row(), session).destination;
  expect(target.kind === 'hubspot' && target.sent?.nextUid).toBe(sent);
});

it('pauses on ambiguous writes, resumes at current mail and respects mid-read removal', async () => {
  await enable();
  respond = (path) => {
    if (path === email) throw new Error('lost response');
  };
  inbox++;
  await runNotificationPass(now());
  expect(row()).toMatchObject({ issue: 'uncertain', credentials: null, nextAt: null });
  inbox++;
  const input = { mailboxId: owner, id: row().id };
  await caller().manage({ ...input, change: { action: 'resume' } });
  expect(row().nextUid).toBe(22);
  const previous = calls.length;
  inbox++;
  onRead = async () => caller().manage({ ...input, change: { action: 'remove' } });
  await runNotificationPass(now());
  expect(calls.length).toBe(previous);
  expect(row()).toBeUndefined();
});

it('stops before another request when the app is disabled or a write was in flight at restart', async () => {
  await enable();
  const current = row();
  const config = readConfig(current, session);
  if (config.destination.kind !== 'hubspot') throw new Error('Expected HubSpot');
  config.destination.progress = { posting: true, uid: 20, folder: 'INBOX', fileIds: [] };
  db.update(channels)
    .set({ config: sealConfig(current, session, config) })
    .run();
  inbox++;
  await runNotificationPass(now());
  expect(row().issue).toBe('uncertain');
  await caller().manage({ mailboxId: owner, id: current.id, change: { action: 'resume' } });
  env.MAIL_HUBSPOT_CLIENT_ID = 'other-app';
  inbox++;
  await runNotificationPass(now());
  expect(row()).toMatchObject({ credentials: null, issue: 'unavailable' });
  expect(calls).toHaveLength(1);
});

it('never switches HubSpot accounts on refresh or submits data after revocation', async () => {
  await enable();
  const current = row();
  const config = readConfig(current, session);
  if (config.destination.kind !== 'hubspot') throw new Error('Expected HubSpot');
  config.destination.tokens.expiresAt = 1;
  db.update(channels)
    .set({ config: sealConfig(current, session, config) })
    .run();
  respond = (path) =>
    path === auth
      ? Response.json({ access_token: 'wrong-portal', hub_id: 999, scopes, expires_in: 1800 })
      : undefined;
  inbox++;
  await runNotificationPass(now());
  expect(calls.map((c) => c.path)).toEqual([auth, auth]);
  expect(row().issue).toBe('delivery');
  expect(row().nextUid).toBe(20);
  await caller().manage({ mailboxId: owner, id: current.id, change: { action: 'pause' } });
  await runNotificationPass(now() + 3600000);
  expect(calls).toHaveLength(2);
});
