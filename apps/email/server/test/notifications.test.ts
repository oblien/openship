import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { createHmac } from 'node:crypto';
import type { ImapFlow } from 'imapflow';
import { buildContext } from '../src/ctx';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import * as imap from '../src/lib/imap';
import * as http from '../src/lib/notification-channels';
import { createGrant, manageAgent, type MailScope } from '../src/mail/grants';
import { toolCaller } from './fixtures/mail-mcp';
import { mailboxId } from '../src/mail/identity';
import { channels, readGrant } from '../src/mail/notifications/channels';
import { runNotificationPass } from '../src/mail/notifications/worker';
import { bindHostedSending, sharedHosting } from '../src/mail/sending-settings';
import { notificationsRouter } from '../src/trpc/routes/notifications';

const defaults = { ...env };
const namespace = 'openship-mail-' + 'a'.repeat(32);
const slack = { kind: 'slack', webhookUrl: 'https://hooks.slack.com/services/T1/B1/secret' } as const;
const discord = { kind: 'discord', webhookUrl: 'https://discord.com/api/webhooks/123/secret' } as const;
const webhook = {
  kind: 'webhook',
  url: 'https://hooks.example.test/post',
  hmacSecret: 'secret-signing-key',
} as const;
const telegram = {
  kind: 'telegram',
  botToken: '123456:' + 'a'.repeat(25),
  chatId: '-1005543',
  messageThreadId: '99',
} as const;
let nextUid: number;
let validity: bigint;
let calls: { url: string; body: string; headers?: Record<string, string> }[];
let opened: number;
let queries: unknown[];
let onOpen: (() => Promise<void>) | undefined;
let status: number;
let response: unknown;
let user = 0;
const now = () => Date.now() + 65_000;
const newSession = () => ({
  email: `watch${++user}@example.test`,
  password: 'login-secret',
  name: null,
  imapHost: 'mail.example.test',
  imapPort: 993,
  smtpHost: 'mail.example.test',
  smtpPort: 587,
  sessionId: crypto.randomUUID(),
  expiresAt: new Date(Date.now() + 60000),
});
function account(session = newSession()) {
  const api = notificationsRouter.createCaller(buildContext(session));
  const owner = mailboxId(session);
  const add = (destination: Parameters<typeof api.connect>[0]['destination'] = slack, filters = {}) =>
    api.connect({ mailboxId: owner, preferences: { label: 'My notices', ...filters }, destination });
  const manage = (id: string, change: Parameters<typeof api.manage>[0]['change']) =>
    api.manage({ mailboxId: owner, id, change });
  return { api, owner, session, add, manage };
}
const rows = () => db.select().from(channels).all();

beforeEach(() => {
  env.DEFAULT_IMAP_HOST = 'mail.example.test';
  env.sendingAdminToken = undefined;
  nextUid = 21;
  validity = 1n;
  opened = 0;
  onOpen = undefined;
  queries = [];
  status = 200;
  response = { ok: true };
  calls = [];
  spyOn(http, 'safeFetch').mockImplementation(async (url, options) => {
    calls.push({ url, body: options!.body!, headers: options?.headers });
    return {
      status,
      ok: status === 200,
      headers: {},
      json: async () => response,
      bytes: async () => Buffer.alloc(0),
      text: async () => '',
    };
  });
  spyOn(imap, 'withImap').mockImplementation(async (_auth, callback) =>
    callback({
      mailboxOpen: async (folder: string, options: unknown) => {
        expect(folder).toBe('INBOX');
        expect(options).toEqual({ readOnly: true });
        opened++;
        await onOpen?.();
        return { uidNext: nextUid, uidValidity: validity };
      },
      fetchAll: async (range: string, query: unknown, options: unknown) => {
        queries.push(query);
        expect(options).toEqual({ uid: true });
        expect(range).toMatch(/^\d+:\d+$/);
        return [20, 21, 22, 23, 24].map((uid) => ({
          uid,
          envelope: {
            from: [{ address: uid === 22 ? 'other@example.test' : 'Billing@example.test' }],
            subject: uid === 23 ? 'Other' : 'Confidential Invoice',
          },
        }));
      },
    } as unknown as ImapFlow),
  );
});
afterEach(() => {
  mock.restore();
  db.delete(channels).run();
  db.delete(schema.mailGrant).run();
  db.delete(schema.mailInstance)
    .where(inArray(schema.mailInstance.id, ['hosted-sending-namespace', 'dedicated-mail-namespace']))
    .run();
  Object.assign(env, defaults);
});

function notificationAgent(
  session: ReturnType<typeof newSession>,
  scopes: MailScope[] = ['mail:notifications'],
) {
  const { id, token } = createGrant(session, { name: 'Notices', scopes, expiresInDays: 1 });
  return { id, call: toolCaller(token) };
}

it('manages existing channels over MCP without exposing credentials or changing destinations', async () => {
  const a = account();
  const { id } = await a.add();
  const { call } = notificationAgent(a.session);
  const list = 'mail_list_notification_channels';
  const update = 'mail_manage_notification_channel';
  const limited = notificationAgent(a.session, ['mail:settings', 'mail:read']);
  await expect(limited.call(list)).rejects.toThrow('not granted');
  await expect(limited.call(update, { id, change: { action: 'test' } })).rejects.toThrow('not granted');
  const foreign = notificationAgent(newSession());
  expect((await foreign.call(list)).channels).toEqual([]);
  await expect(foreign.call(update, { id, change: { action: 'remove' } })).rejects.toThrow('not found');
  const initial = await call(list);
  expect(initial.channels[0]).toMatchObject({ id, kind: 'slack', enabled: true });
  expect(JSON.stringify(initial)).not.toContain('secret');
  const edit = { action: 'edit', preferences: { label: 'Billing', subject: 'Invoice' } };
  await expect(call(update, { id, change: { ...edit, destination: discord } })).rejects.toThrow();
  await call(update, { id, change: edit });
  expect((await a.api.list()).channels[0]?.preferences).toEqual(edit.preferences);
  await call(update, { id, change: { action: 'pause' } });
  expect(rows()[0]?.credentials).toBeNull();
  await call(update, { id, change: { action: 'resume' } });
  expect((await call(list)).channels[0].enabled).toBe(true);
  await call(update, { id, change: { action: 'test' } });
  expect(calls.map((c) => c.url)).toEqual([slack.webhookUrl, slack.webhookUrl]);
  await call(update, { id, change: { action: 'remove' } });
  expect(rows()).toEqual([]);
});

it('keeps a channel paused if MCP access is withdrawn during resume', async () => {
  const a = account();
  const { id } = await a.add();
  await a.manage(id, { action: 'pause' });
  const agent = notificationAgent(a.session);
  onOpen = async () => {
    manageAgent(a.session, agent.id);
  };
  await expect(
    agent.call('mail_manage_notification_channel', { id, change: { action: 'resume' } }),
  ).rejects.toThrow('revoked');
  expect(rows()[0]?.credentials).toBeNull();
});

it('rejects signed-out calls, stale tabs, and every operation on a different mailbox', async () => {
  const a = account(),
    b = account();
  await expect(notificationsRouter.createCaller(buildContext(null)).list()).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  const { id } = await a.add();
  expect((await b.api.list()).channels).toEqual([]);
  await expect(
    b.api.connect({ mailboxId: a.owner, preferences: { label: 'Other' }, destination: slack }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  for (const action of ['test', 'pause', 'resume', 'remove'] as const) {
    await expect(b.manage(id, { action })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  }
  await expect(b.manage(id, { action: 'edit', preferences: { label: 'Other' } })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  expect(calls).toHaveLength(1);
  expect(rows()).toHaveLength(1);
});

it('shares only the new matching count, with one mailbox read and no credentials or headers in responses', async () => {
  bindHostedSending(sharedHosting);
  const a = account();
  const filters = { sender: 'BILLING@example.test', subject: 'invoice' };
  await a.add(telegram, filters);
  await a.add(discord);
  const list = JSON.stringify(await a.api.list());
  expect(list).not.toContain(telegram.botToken);
  expect(list).not.toContain(telegram.chatId);
  expect(list).not.toContain('secret');
  const stored = rows()[0]!;
  expect(stored.config.toString()).not.toContain('invoice');
  expect(stored.credentials!.toString()).not.toContain(a.session.password);
  expect(() => readGrant({ ...stored, id: 'different' })).toThrow();
  expect(await runNotificationPass()).toBe(0);
  nextUid = 25;
  const at = now();
  await Promise.all([runNotificationPass(at), runNotificationPass(at)]);
  expect(opened).toBe(3);
  expect(queries).toEqual([{ uid: true, envelope: true }]);
  expect(calls).toHaveLength(4);
  const send = calls.find((call) => call.url.includes('telegram') && call.body.includes('New mail'))!;
  expect(JSON.parse(send.body)).toMatchObject({ chat_id: telegram.chatId, message_thread_id: 99 });
  expect(send.body).toContain('2 new messages');
  expect(calls.some((call) => call.url === discord.webhookUrl && call.body.includes('4 new messages'))).toBe(
    true,
  );
  for (const { body } of calls) expect(body).not.toMatch(/invoice|confidential|example.test|login-secret/i);
  await runNotificationPass(at + 61_000);
  expect(calls).toHaveLength(4);
});

it('checks placement at setup and delivery and blocks unsupported targets before contacting them', async () => {
  const a = account();
  await a.add(webhook);
  bindHostedSending(sharedHosting);
  expect((await a.api.list()).allowsWebhook).toBe(false);
  await expect(a.add(webhook)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(opened).toBe(1);
  for (const webhookUrl of [
    'https://hooks.slack.com.evil.test/services/T/B/X',
    'https://hooks.slack.com/services/../bad',
    'https://hooks.slack.com@evil.test/',
  ]) {
    await expect(a.add({ ...slack, webhookUrl })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
  nextUid++;
  await runNotificationPass(now());
  expect(rows()[0]!.credentials).toBeNull();
  expect(calls).toHaveLength(1);
});

it('allows a dedicated mailbox to sign public webhooks but denies private, unbound and non-dedicated installations', async () => {
  const a = account();
  env.sendingAdminToken = 'managed';
  expect((await a.api.list()).allowsWebhook).toBe(false);
  bindHostedSending(namespace);
  await expect(a.add(webhook)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  bindHostedSending(namespace, true);
  for (const url of [
    'http://example.test',
    'https://127.0.0.1',
    'https://localhost/',
    'https://[::1]',
    'https://10.0.0.1/hook',
  ])
    await expect(a.add({ ...webhook, url })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await a.add(webhook);
  expect(calls).toHaveLength(1);
  const { headers, body } = calls[0]!;
  expect(headers?.['X-Openship-Signature-256']).toBe(
    'sha256=' + createHmac('sha256', webhook.hmacSecret).update(body).digest('hex'),
  );
});

it('does not store failed connections and throttles test requests', async () => {
  const a = account();
  response = { ok: false, description: 'secret' };
  for (let i = 0; i < 6; i++) await expect(a.add(telegram)).rejects.toThrow('Test failed');
  await expect(a.add()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  expect(rows()).toHaveLength(0);
});

it('limits parallel connects per mailbox and isolates an edited filter', async () => {
  const a = account();
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => a.add()));
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
  const id = rows()[0]!.id;
  await a.manage(id, { action: 'edit', preferences: { label: 'Billing', subject: 'Refund' } });
  nextUid++;
  const before = calls.length;
  await runNotificationPass(now());
  expect(calls.length - before).toBe(4);
});

it('retries a pending digest with the same id after restart, then advances the cursor', async () => {
  const a = account();
  await a.add(webhook);
  nextUid++;
  status = 503;
  await runNotificationPass(now());
  expect(queries).toEqual([{ uid: true }]);
  const pending = rows()[0]!;
  expect(pending.pending?.count).toBe(1);
  status = 200;
  nextUid++;
  await runNotificationPass(pending.nextAt!);
  expect(calls[1]!.body).toBe(calls[2]!.body);
  expect(rows()[0]!.pending).toBeNull();
  await runNotificationPass(rows()[0]!.nextAt!);
  expect(calls[3]!.body).not.toBe(calls[2]!.body);
  expect(rows()[0]!.nextUid).toBe(nextUid);
});

it('drops the IMAP grant on pause, resumes at the current UID and stops on reset', async () => {
  const a = account();
  const { id } = await a.add();
  await a.manage(id, { action: 'pause' });
  expect(rows()[0]!.credentials).toBeNull();
  nextUid += 3;
  expect(await runNotificationPass(now())).toBe(0);
  await a.manage(id, { action: 'resume' });
  await runNotificationPass(now());
  expect(calls).toHaveLength(1);
  validity++;
  nextUid++;
  await runNotificationPass(rows()[0]!.nextAt!);
  expect(rows()[0]!.issue).toBe('mailbox');
  expect(rows()[0]!.credentials).toBeNull();
  await a.manage(id, { action: 'remove' });
  expect(rows()).toHaveLength(0);
});

it('never reuses old credentials after rotation or an IMAP auth rejection', async () => {
  const a = account();
  const { id } = await a.add();
  const replacement = account({ ...a.session, password: 'changed' });
  expect((await replacement.api.list()).channels[0]!.kind).toBeNull();
  await expect(replacement.manage(id, { action: 'resume' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  spyOn(imap, 'withImap').mockRejectedValue({
    authenticationFailed: true,
    responseStatus: 'NO',
    serverResponseCode: 'AUTHENTICATIONFAILED',
  });
  await runNotificationPass(now());
  expect(rows()[0]!.credentials).toBeNull();
  expect(calls).toHaveLength(1);
});

it('rechecks the revision if a user revokes access during an IMAP read', async () => {
  const a = account();
  const { id } = await a.add();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  onOpen = async () => {
    started.resolve();
    await release.promise;
  };
  nextUid++;
  const pass = runNotificationPass(now());
  await started.promise;
  await a.manage(id, { action: 'remove' });
  release.resolve();
  await pass;
  expect(rows()).toHaveLength(0);
  expect(calls).toHaveLength(1);
});

it('backs off transient inbox failures separately and pauses after five failed deliveries', async () => {
  const a = account();
  await a.add(discord);
  nextUid++;
  onOpen = async () => {
    throw new Error('temporarily unavailable');
  };
  for (let attempt = 1; attempt <= 4; attempt++) {
    await runNotificationPass(rows()[0]!.nextAt!);
    expect(rows()[0]).toMatchObject({ failures: attempt, issue: 'connection' });
  }
  onOpen = undefined;
  status = 503;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const at = rows()[0]!.nextAt!;
    await runNotificationPass(at);
    expect(rows()[0]).toMatchObject({
      failures: attempt,
      issue: 'delivery',
      nextAt: at + 60_000 * 2 ** (attempt - 1),
    });
  }
  await runNotificationPass(rows()[0]!.nextAt!);
  expect(rows()[0]).toMatchObject({ credentials: null, nextAt: null, pending: null, issue: 'delivery' });
  expect(calls).toHaveLength(6);
});

it.each([
  ['missing', undefined, 993],
  ['different host', 'mail.other.test', 993],
  ['different port', 'mail.example.test', 1993],
] as const)('stops hosted alerts when the pinned IMAP server changes (%s)', async (_, host, port) => {
  const a = account();
  bindHostedSending(namespace, true);
  await a.add(webhook);
  env.DEFAULT_IMAP_HOST = host;
  env.DEFAULT_IMAP_PORT = port;
  expect((await a.api.list()).allowsWebhook).toBe(false);
  nextUid++;
  await runNotificationPass(now());
  expect(rows()[0]).toMatchObject({ credentials: null, nextAt: null, issue: 'unavailable' });
  expect(opened).toBe(1);
  expect(calls).toHaveLength(1);
});
