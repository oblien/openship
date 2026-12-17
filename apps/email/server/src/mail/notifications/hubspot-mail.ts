import type { FetchMessageObject, ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { z } from 'zod';
import type { Channel, preferences } from './channels';
import type { HubSpot, MailEvent } from './hubspot';

const MiB = 1024 * 1024;
const sourceLimit = 8 * MiB;
type Filters = z.infer<typeof preferences>;

function contact(message: FetchMessageObject, inbound: boolean, email: string, filters: Filters) {
  const envelope = message.envelope;
  if (envelope?.from?.length !== 1) return;
  const from = envelope.from[0]?.address?.toLowerCase();
  if (!inbound && (!envelope.inReplyTo || from !== email)) return;
  const address = inbound ? from : envelope.to?.[0]?.address?.toLowerCase();
  if (!address || address === email || !z.email().max(254).safeParse(address).success) return;
  if (filters.sender && address !== filters.sender) return;
  if (filters.subject && !envelope.subject?.toLowerCase().includes(filters.subject.toLowerCase())) return;
  return address;
}

async function content(client: ImapFlow, uid: number, event: MailEvent, options: HubSpot['options']) {
  const raw = await client.fetchOne(
    uid,
    { uid: true, source: { start: 0, maxLength: sourceLimit + 1 } },
    { uid: true },
  );
  if (!raw || raw.uid !== uid || !raw.source) throw new Error('Message unavailable');
  if (raw.source.length > sourceLimit) return;
  const parsed = await simpleParser(raw.source, {
    skipImageLinks: true,
    skipTextToHtml: true,
    skipHtmlToText: true,
  });
  if (options.includeBody) event.text = parsed.text?.slice(0, 32_000);
  if (!options.includeAttachments) return;
  let total = 0;
  for (const file of parsed.attachments) {
    if (event.files.length === 10) break;
    if (
      file.contentDisposition !== 'attachment' ||
      !file.content.length ||
      file.content.length > 2 * MiB ||
      total + file.content.length > 5 * MiB
    )
      continue;
    const name =
      file.filename
        ?.replace(/[^\p{L}\p{N}._ -]/gu, '_')
        .replace(/^\.+/, '')
        .slice(0, 150) || 'attachment';
    event.files.push(new File([new Uint8Array(file.content)], name, { type: 'application/octet-stream' }));
    total += file.content.length;
  }
}

// Process one matching UID per pass to bound memory and remote side effects.
// Mailbox contents are read through the channel's own authenticated IMAP grant.
export async function readHubSpotMail(
  client: ImapFlow,
  row: Channel,
  email: string,
  filters: Filters,
  destination: HubSpot,
  maxRange: number,
) {
  const { options, progress } = destination;
  const folders: ('INBOX' | 'Sent')[] = [];
  if (options.logIncoming) folders.push('INBOX');
  if (options.logReplies) folders.push('Sent');
  if (destination.preferSent) folders.reverse();
  let backlog = false;
  for (const folder of folders) {
    if (progress && folder !== progress.folder) continue;
    const inbound = folder === 'INBOX';
    const cursor = inbound ? row : destination.sent;
    const box = await client.mailboxOpen(folder, { readOnly: true });
    if (
      !cursor ||
      !box.uidNext ||
      String(box.uidValidity) !== cursor.uidValidity ||
      box.uidNext < cursor.nextUid
    )
      return { issue: 'mailbox' } as const;
    const through = Math.min(box.uidNext - 1, cursor.nextUid + maxRange - 1);
    if (through < cursor.nextUid) continue;
    backlog ||= through < box.uidNext - 1;
    const messages = await client.fetchAll(
      cursor.nextUid + ':' + through,
      { uid: true, envelope: true, internalDate: true },
      { uid: true },
    );
    for (const message of messages.sort((a, b) => a.uid - b.uid)) {
      if (message.uid < cursor.nextUid || message.uid > through) continue;
      const address = contact(message, inbound, email.toLowerCase(), filters);
      if (!address) continue;
      if (progress && message.uid !== progress.uid) return { issue: 'uncertain' } as const;
      const event: MailEvent = {
        address,
        inbound,
        reply: !!message.envelope?.inReplyTo,
        files: [],
        timestamp: new Date(message.internalDate ?? '').getTime() || Date.now(),
        subject: options.includeSubject ? message.envelope?.subject?.slice(0, 500) : undefined,
      };
      if (options.includeBody || options.includeAttachments)
        await content(client, message.uid, event, options);
      destination.progress ??= { uid: message.uid, folder, posting: false, fileIds: [] };
      destination.preferSent = inbound;
      return { event, cursor, backlog: backlog || message.uid < through || folders.length > 1 };
    }
    if (progress) return { issue: 'uncertain' } as const;
    cursor.nextUid = through + 1;
  }
  return progress ? ({ issue: 'uncertain' } as const) : { backlog };
}
