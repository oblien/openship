import { and, asc, eq, lte } from 'drizzle-orm';
import type { FetchMessageObject } from 'imapflow';
import { db } from '../../db';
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
  type Channel,
} from './channels';
import { deliver } from './delivery';

const parallelMailboxes = 4;
const maxRange = 128;
// Worst case per channel is a 15s IMAP deadline, 2s teardown and 8s HTTP deadline.
const leaseMs = 30_000 * maxChannels;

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

async function checkInbox(watches: Watch[], now: number) {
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

async function pollMailbox(owner: string, now: number) {
  // SQLite claims all due destinations for one mailbox in one statement.
  // A crash releases them automatically after the lease. No long-lived sockets.
  const rows = db
    .update(channels)
    .set({ nextAt: now + leaseMs })
    .where(and(eq(channels.mailboxId, owner), lte(channels.nextAt, now)))
    .returning()
    .all();
  const groups = new Map<string, Watch[]>();
  for (const row of rows) {
    try {
      const watch = open(row);
      // Never reuse a successful login to authorize a previous mailbox password.
      const key = watch.mailbox.password;
      const group = groups.get(key) ?? [];
      group.push(watch);
      groups.set(key, group);
    } catch {
      save(row, { ...paused, issue: 'unavailable' });
    }
  }
  for (const group of groups.values()) {
    try {
      await checkInbox(group, now);
    } catch (error) {
      const rejected = classifyImapFailure(error) === 'credentials';
      for (const { row } of group) {
        if (rejected) save(row, { ...paused, issue: 'mailbox' });
        else retry(row, 'connection', now);
      }
    }
  }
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
  async function tick() {
    if (running) return;
    running = true;
    try {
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
