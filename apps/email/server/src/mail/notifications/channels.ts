import { TRPCError } from '@trpc/server';
import { and, eq, min } from 'drizzle-orm';
import { z } from 'zod';
import { db, schema } from '../../db';
import { decryptSecret, encryptSecret } from '../../lib/crypto';
import { withImap } from '../../lib/imap';
import { createRateLimiter } from '../../lib/rate-limit';
import { env } from '../../env';
import { isPinnedImapHost, mailHostingPlacement } from '../sending-settings';
import { defaultMailHosts } from '../../lib/session';
import { mailboxAuth, mailboxCredentials, mailboxId, type MailboxCredentials } from '../identity';
import type { ChannelApproval } from './authorization';
import { allowsWebhook, deliver, destination } from './delivery';
import { hubspot, publicHubSpot, type HubSpotOptions } from './hubspot';

const tests = createRateLimiter({ windowMs: 60_000, max: 6 });
export function limitTests(owner: string) {
  if (!tests.hit(owner).ok)
    throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Try again in a minute.' });
}

export const channels = schema.notificationChannel;
export type Channel = typeof channels.$inferSelect;
export const maxChannels = 5;
export const pollInterval = 60_000;

export const preferences = z.strictObject({
  label: z.string().trim().min(1).max(64),
  sender: z.email().max(254).toLowerCase().optional(),
  subject: z.string().trim().min(1).max(120).optional(),
});
export const directSetup = z.object({ preferences, destination });
const configuration = z.strictObject({ preferences, destination: z.union([destination, hubspot]) });
type Configuration = z.infer<typeof configuration>;
type Key = Pick<Channel, 'mailboxId' | 'id'>;
export const owned = (key: Key) => and(eq(channels.mailboxId, key.mailboxId), eq(channels.id, key.id));
const grantContext = (key: Key) => `notifications/${key.mailboxId}/${key.id}`;

// A reset or reassigned address must not silently resume an old destination.
// Bind the sealed settings to the same credential the owner used at setup.
function configContext(key: Key, mailbox: MailboxCredentials) {
  return grantContext(key) + '/config/' + mailbox.password;
}

export function sealConfig(key: Key, mailbox: MailboxCredentials, config: Configuration) {
  return encryptSecret(JSON.stringify(config), configContext(key, mailbox));
}

export function readConfig(row: Channel, mailbox: MailboxCredentials) {
  const config = configuration.parse(JSON.parse(decryptSecret(row.config, configContext(row, mailbox))));
  if (config.destination.kind === 'webhook' && !allowsWebhook(mailbox))
    throw new Error('Channel unavailable');
  if (
    config.destination.kind === 'hubspot' &&
    (!env.MAIL_HUBSPOT_CLIENT_SECRET ||
      !env.MAIL_PUBLIC_URL ||
      config.destination.clientId !== env.MAIL_HUBSPOT_CLIENT_ID)
  )
    throw new Error('HubSpot app unavailable');
  return config;
}

export function readGrant(row: Channel) {
  if (!row.credentials) throw new Error('Notifications paused');
  const mailbox = JSON.parse(decryptSecret(row.credentials, grantContext(row))) as MailboxCredentials;
  if (mailboxId(mailbox) !== row.mailboxId || !currentHost(mailbox)) throw new Error('Mailbox changed');
  return mailbox;
}

function currentHost(mailbox: MailboxCredentials) {
  if (env.DEFAULT_IMAP_HOST) return isPinnedImapHost(mailbox.imapHost, mailbox.imapPort);
  if (env.sendingAdminToken || mailHostingPlacement() !== 'standalone') return false;
  const { imapHost, imapPort } = defaultMailHosts(mailbox.email);
  return imapHost.toLowerCase() === mailbox.imapHost.toLowerCase() && imapPort === mailbox.imapPort;
}

function requireConfig(row: Channel, mailbox: MailboxCredentials) {
  try {
    return readConfig(row, mailbox);
  } catch {
    // Credential changed, or this channel is no longer supported.
  }
  throw new TRPCError({ code: 'FORBIDDEN', message: 'Remove this channel and connect it again.' });
}

export function listChannels(mailbox: MailboxCredentials) {
  const owner = mailboxId(mailbox);
  const rows = db.select().from(channels).where(eq(channels.mailboxId, owner)).all();
  return {
    mailboxId: owner,
    email: mailbox.email,
    allowsWebhook: allowsWebhook(mailbox),
    maxChannels,
    channels: rows.map((row) => {
      try {
        const config = requireConfig(row, mailbox);
        return {
          id: row.id,
          kind: config.destination.kind,
          preferences: config.preferences,
          hubspot: config.destination.kind === 'hubspot' ? publicHubSpot(config.destination) : undefined,
          enabled: !!row.credentials,
          issue: row.issue,
          lastSentAt: row.lastSentAt,
        };
      } catch {
        return { id: row.id, kind: null, enabled: false, issue: 'unavailable' as const };
      }
    }),
  };
}

function find(key: Key) {
  const row = db.select().from(channels).where(owned(key)).get();
  if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Channel not found.' });
  return row;
}

async function startAtInbox(mailbox: MailboxCredentials, target: Configuration['destination']) {
  try {
    if (!currentHost(mailbox)) throw new Error('Mailbox changed');
    return await withImap(
      mailboxAuth(mailbox).imap,
      async (client) => {
        const inbox = await client.mailboxOpen('INBOX', { readOnly: true });
        if (!inbox.uidValidity || !inbox.uidNext) throw new Error('Missing inbox cursor');
        const cursor = { uidValidity: String(inbox.uidValidity), nextUid: inbox.uidNext };
        if (target.kind === 'hubspot') {
          delete target.progress;
          if (target.options.logReplies) {
            const sent = await client.mailboxOpen('Sent', { readOnly: true });
            if (!sent.uidValidity || !sent.uidNext) throw new Error('Missing Sent cursor');
            target.sent = { uidValidity: String(sent.uidValidity), nextUid: sent.uidNext };
          }
        }
        return cursor;
      },
      { label: 'notification-setup', timeoutMs: 12_000 },
    );
  } catch {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Could not verify your inbox. Sign in again and retry.',
    });
  }
}

async function sendTest(mailbox: MailboxCredentials, config: Configuration) {
  if (config.destination.kind === 'hubspot')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'HubSpot does not send test alerts.' });
  try {
    await deliver(mailbox, config.destination);
  } catch {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Test failed. Check the destination and its permissions.',
    });
  }
}

// Coalesce new channels with the next scheduled inbox check where possible.
function firstCheck(owner: string) {
  const next = db
    .select({ at: min(channels.nextAt) })
    .from(channels)
    .where(eq(channels.mailboxId, owner))
    .get()?.at;
  const now = Date.now();
  return next && next > now && next <= now + pollInterval ? next : now + pollInterval;
}

function grant(key: Key, mailbox: MailboxCredentials) {
  return encryptSecret(JSON.stringify(mailboxCredentials(mailbox)), grantContext(key));
}

export async function connect(
  mailbox: MailboxCredentials,
  setup: z.infer<typeof directSetup> | ChannelApproval<Configuration>,
) {
  const { config, consume } = 'config' in setup ? setup : { config: setup, consume: undefined };
  if (config.destination.kind === 'webhook' && !allowsWebhook(mailbox))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Custom webhooks are unavailable for this mailbox.' });
  const key = { mailboxId: mailboxId(mailbox), id: crypto.randomUUID() };
  const condition = eq(channels.mailboxId, key.mailboxId);
  const checkLimit = (connection: Pick<typeof db, 'select'>) => {
    const rows = connection.select().from(channels).where(condition).all();
    if (rows.length >= maxChannels)
      throw new TRPCError({ code: 'CONFLICT', message: 'Remove a channel before adding another.' });
    if (config.destination.kind === 'hubspot') {
      for (const row of rows) {
        let existing;
        try {
          existing = readConfig(row, mailbox);
        } catch {
          continue;
        }
        if (existing.destination.kind === 'hubspot')
          throw new TRPCError({ code: 'CONFLICT', message: 'HubSpot is already connected.' });
      }
    }
  };
  checkLimit(db);
  const cursor = await startAtInbox(mailbox, config.destination);
  if (!consume) await sendTest(mailbox, config);
  db.transaction(
    (tx) => {
      // Parallel verifications cannot oversubscribe a single mailbox.
      checkLimit(tx);
      // Only an approved setup may skip the test. Consume it in the same
      // transaction as the channel so failed verification remains retryable.
      consume?.(tx);
      tx.insert(channels)
        .values({
          ...key,
          ...cursor,
          nextAt: firstCheck(key.mailboxId),
          credentials: grant(key, mailbox),
          config: sealConfig(key, mailbox, config),
        })
        .run();
    },
    { behavior: 'immediate' },
  );
  return { id: key.id };
}

export const change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('pause') }),
  z.strictObject({ action: z.literal('resume') }),
  z.strictObject({ action: z.literal('test') }),
  z.strictObject({ action: z.literal('remove') }),
  z.strictObject({ action: z.literal('edit'), preferences }),
]);

export const manageInput = z.object({ id: z.uuid(), change });

export const paused = { credentials: null, nextAt: null, pending: null, failures: 0, issue: null };

export async function manage(
  mailbox: MailboxCredentials,
  id: string,
  input: z.infer<typeof change>,
  authorize?: (sync?: HubSpotOptions) => void,
) {
  const owner = mailboxId(mailbox);
  if (input.action === 'test') limitTests(owner);
  const row = find({ mailboxId: owner, id });
  if (input.action === 'remove') {
    db.delete(channels).where(owned(row)).run();
    return;
  }
  const revision = row.revision + 1;
  if (input.action === 'pause') {
    db.update(channels)
      .set({ ...paused, revision })
      .where(owned(row))
      .run();
    return;
  }
  const config = requireConfig(row, mailbox);
  if (input.action === 'test') return sendTest(mailbox, config);
  const sync = config.destination.kind === 'hubspot' ? config.destination.options : undefined;
  authorize?.(sync);
  if (input.action === 'edit') {
    // Preserve delivery progress on a rename. A changed filter must re-evaluate
    // any pending range before sending a previously matched count.
    const filtersChanged =
      input.preferences.sender !== config.preferences.sender ||
      input.preferences.subject !== config.preferences.subject;
    db.update(channels)
      .set({
        config: sealConfig(row, mailbox, { ...config, preferences: input.preferences }),
        ...((filtersChanged || config.destination.kind === 'hubspot') && { pending: null, revision }),
      })
      .where(owned(row))
      .run();
    return;
  }
  if (row.credentials) return;
  const cursor = await startAtInbox(mailbox, config.destination);
  // Resuming opens the inbox asynchronously. A grant may change during that work.
  authorize?.(sync);
  const result = db
    .update(channels)
    .set({
      ...paused,
      revision,
      ...cursor,
      config: sealConfig(row, mailbox, config),
      credentials: grant(row, mailbox),
      nextAt: firstCheck(row.mailboxId),
    })
    .where(and(owned(row), eq(channels.revision, row.revision)))
    .returning({ id: channels.id })
    .get();
  if (!result) throw new TRPCError({ code: 'CONFLICT', message: 'Channel changed. Reload and try again.' });
}
