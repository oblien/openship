import { and, asc, eq, lte } from 'drizzle-orm';
import type { FetchMessageObject } from 'imapflow';
import { db, schema } from '../../db';
import { withImap } from '../../lib/imap';
import { classifyImapFailure } from '../../lib/imap-errors';
import { mailboxAuth } from '../identity';
import {
  channels,
  maxChannels,
  owned,
  paused,
  pollInterval,
  readConfig,
  readGrant,
  sealConfig,
  type Channel,
} from './channels';
import { deliver, type Destination } from './delivery';
import { type HubSpot, syncHubSpot } from './hubspot';
import { readHubSpotMail } from './hubspot-mail';

const parallelMailboxes = 4;
const maxRange = 128;
// Allow for the bounded CRM requests (up to ten files) as well as count alerts.
const leaseMs = 30_000 * maxChannels + 150_000;

// Both the worker's lease and the user's settings revision must still match.
// Revoking or editing a channel invalidates any in-flight inbox read.
function save(row: Channel, values: Partial<Channel>) {
  return db
    .update(channels)
    .set(values)
    .where(and(owned(row), eq(channels.revision, row.revision), eq(channels.nextAt, row.nextAt!)))
    .returning({ id: channels.id })
    .get();
}

function retry(row: Channel, issue: 'delivery' | 'connection', now: number) {
  const failures = row.issue === issue ? row.failures + 1 : 1;
  if (issue === 'delivery' && failures >= 5) {
    save(row, { ...paused, issue });
    return;
  }
  save(row, {
    failures,
    issue,
    nextAt: now + pollInterval * Math.min(15, 2 ** (failures - 1)),
  });
}

function open(row: Channel) {
  const mailbox = readGrant(row);
  return { row, mailbox, ...readConfig(row, mailbox) };
}
type Watch = ReturnType<typeof open>;

function matches({ preferences }: Watch, message: FetchMessageObject) {
  const { sender, subject } = preferences;
  return (
    (!sender || message.envelope?.from?.some((from) => from.address?.toLowerCase() === sender)) &&
    (!subject || message.envelope?.subject?.toLowerCase().includes(subject.toLowerCase()))
  );
}

async function checkHubSpot(watch: Watch, destination: HubSpot, now: number) {
  const { row, mailbox, preferences } = watch;
  if (destination.progress?.posting) {
    save(row, { ...paused, issue: 'uncertain' });
    return;
  }
  const result = await withImap(
    mailboxAuth(mailbox).imap,
    (client) => readHubSpotMail(client, row, mailbox.email, preferences, destination, maxRange),
    { label: 'notifications-hubspot', timeoutMs: 15_000 },
  );
  if (result.issue) {
    save(row, { ...paused, issue: result.issue });
    return;
  }
  const config = () => sealConfig(row, mailbox, { preferences, destination });
  const checkpoint = () => {
    if (!save(row, { config: config() })) throw new Error('Channel changed');
  };
  let logged = false;
  if (result.event) {
    try {
      logged = await syncHubSpot(destination, mailbox.email, result.event, checkpoint);
      result.cursor.nextUid = destination.progress!.uid + 1;
      delete destination.progress;
    } catch {
      if (destination.progress?.posting) save(row, { ...paused, issue: 'uncertain' });
      else retry(row, 'delivery', now);
      return;
    }
  }
  // A completed email and both folder cutoffs are committed together.
  save(row, {
    config: config(),
    nextUid: row.nextUid,
    nextAt: now + (result.backlog ? 1000 : pollInterval),
    failures: 0,
    issue: null,
    ...(logged && { lastSentAt: now }),
  });
}

type AlertWatch = Watch & { destination: Destination };
async function checkInbox(watches: AlertWatch[], now: number) {
  // Each range is bounded even if delivery has been offline for days. The
  // per-connection cutoff also handles mail arriving between two signups.
  const batches = await withImap(
    mailboxAuth(watches[0]!.mailbox).imap,
    async (client) => {
      const inbox = await client.mailboxOpen('INBOX', { readOnly: true });
      if (!inbox.uidValidity || !inbox.uidNext) throw new Error('Missing inbox cursor');
      const next = inbox.uidNext;
      const filter = watches.some(({ preferences }) => preferences.sender || preferences.subject);
      const messages = new Map<string, FetchMessageObject[]>();
      const results = [];
      for (const watch of watches) {
        const { row } = watch;
        if (String(inbox.uidValidity) !== row.uidValidity || next < row.nextUid) {
          results.push({ watch, reset: true } as const);
          continue;
        }
        if (row.pending) {
          results.push({ watch, pending: row.pending });
          continue;
        }
        const through = Math.min(next - 1, row.nextUid + maxRange - 1);
        let count = 0;
        if (through >= row.nextUid) {
          // A numeric end avoids IMAP's reversed n:* range when there is no new mail.
          const range = `${row.nextUid}:${through}`;
          let batch = messages.get(range);
          if (!batch) {
            batch = await client.fetchAll(
              range,
              { uid: true, ...(filter && { envelope: true }) },
              { uid: true },
            );
            messages.set(range, batch);
          }
          count = batch.filter(
            (message) => message.uid >= row.nextUid && message.uid <= through && matches(watch, message),
          ).length;
        }
        results.push({ watch, pending: { through, count, at: now } });
      }
      return results;
    },
    { label: 'notifications', timeoutMs: 15_000 },
  );

  for (const batch of batches) {
    const { row, mailbox, destination } = batch.watch;
    if ('reset' in batch) {
      save(row, { ...paused, issue: 'mailbox' });
      continue;
    }
    const { pending } = batch;
    if (pending.count) {
      // Persist only a count and UID range. A retry carries the same webhook event id.
      if (!save(row, { pending })) continue;
      try {
        await deliver(mailbox, destination, {
          id: `${row.id}.${row.uidValidity}.${pending.through}`,
          count: pending.count,
          at: pending.at,
        });
      } catch {
        retry(row, 'delivery', now);
        continue;
      }
    }
    save(row, {
      nextUid: pending.through + 1,
      nextAt: now + pollInterval,
      failures: 0,
      issue: null,
      pending: null,
      ...(pending.count && { lastSentAt: now }),
    });
  }
}

function inboxFailure(row: Channel, error: unknown, now: number) {
  if (classifyImapFailure(error) === 'credentials') save(row, { ...paused, issue: 'mailbox' });
  else retry(row, 'connection', now);
}

async function pollMailbox(owner: string, now: number) {
  // SQLite claims all due destinations for one mailbox in one statement.
  // A crash releases them automatically after the lease. No long-lived sockets.
  const rows = db
    .update(channels)
    .set({ nextAt: now + leaseMs })
    .where(and(eq(channels.mailboxId, owner), lte(channels.nextAt, now)))
    .returning()
    .all();
  const groups = new Map<string, AlertWatch[]>();
  const syncs: Promise<void>[] = [];
  for (const row of rows) {
    try {
      const watch = open(row);
      // Never reuse a successful login to authorize a previous mailbox password.
      const { destination } = watch;
      if (destination.kind === 'hubspot') {
        // Large uploads must not hold up this mailbox's count alerts.
        syncs.push(checkHubSpot(watch, destination, now).catch((error) => inboxFailure(row, error, now)));
        continue;
      }
      const key = watch.mailbox.password;
      const group = groups.get(key) ?? [];
      group.push({ ...watch, destination });
      groups.set(key, group);
    } catch {
      save(row, { ...paused, issue: 'unavailable' });
    }
  }
  for (const group of groups.values()) {
    try {
      await checkInbox(group, now);
    } catch (error) {
      for (const { row } of group) inboxFailure(row, error, now);
    }
  }
  await Promise.all(syncs);
}

export async function runNotificationPass(now = Date.now()) {
  const due = db
    .select({ owner: channels.mailboxId })
    .from(channels)
    .where(lte(channels.nextAt, now))
    .orderBy(asc(channels.nextAt))
    .limit(parallelMailboxes * maxChannels)
    .all();
  const owners = [...new Set(due.map((row) => row.owner))].slice(0, parallelMailboxes);
  await Promise.all(owners.map((owner) => pollMailbox(owner, now)));
  return owners.length;
}

export function startNotificationWorker() {
  let running = false;
  let cleanupAt = 0;
  async function tick() {
    if (running) return;
    running = true;
    try {
      if (Date.now() >= cleanupAt) {
        const pending = schema.hubspotAuthorization;
        db.delete(pending).where(lte(pending.expiresAt, Date.now())).run();
        cleanupAt = Date.now() + 10 * 60_000;
      }
      // Drain due batches, then return to a single indexed idle check.
      while ((await runNotificationPass()) === parallelMailboxes) await Bun.sleep(50);
    } catch {
      console.error('[mail] Could not check notification channels. Retrying.');
    } finally {
      running = false;
    }
  }
  const timer = setInterval(tick, 5_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
