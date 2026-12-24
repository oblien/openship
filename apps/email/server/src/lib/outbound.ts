import { createHash, randomUUID } from 'node:crypto';
import addresses from 'email-addresses';
import Oblien, { OblienError, type MailAttachment } from 'oblien';
import { z } from 'zod';
import { hostedSendingNamespace, isPinnedImapHost, permitsSendingNamespace, sendingSettings } from '../mail/sending-settings';
import { managedAttachmentUsage } from './schemas';
import { env } from '../env';
import { withImap, type ImapAuth } from './imap';
import { createRateLimiter } from './rate-limit';
import { sendMail, type SendInput, type SmtpAuth } from './smtp';

export const mailboxSendsPerMinute = 30;
const mailboxLimit = createRateLimiter({ windowMs: 60_000, max: mailboxSendsPerMinute });
const mailReceipt = z.object({
  id: z.string().min(1),
  state: z.enum(['queued', 'dispatching', 'unknown', 'accepted', 'delivered', 'delayed', 'failed', 'suppressed', 'bounced', 'complained']),
});

/** A definite rejection with a reason safe to display to the mailbox owner. */
export class SendRejected extends Error {}
export class RecipientRejected extends SendRejected {}
export class SendingThrottled extends SendRejected {
  constructor(message: string, readonly retryAfterMs = 60_000, readonly scope: 'mailbox' | 'workspace' = 'mailbox') {
    super(message);
  }
}

function retryAfterMs(value: string | null) {
  if (!value) return;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return seconds <= 86_400 ? seconds * 1000 : undefined;
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return;
  const delay = date.getTime() - Date.now();
  return delay >= 0 && delay <= 86_400_000 ? delay : undefined;
}

// Supplied only by the campaign worker. Ordinary send inputs cannot supply headers or bypass screening.
interface NewsletterDelivery {
  unsubscribeUrl: string;
  listId: string;
  campaignId: string;
  workspace: string | null;
  beforeSubmit: () => void;
}

function parseMailbox(value: string) {
  const parsed = addresses.parseOneAddress({ input: value, rfc6532: true });
  if (parsed?.type !== 'mailbox') throw new SendRejected('Invalid mailbox address.');
  return parsed;
}

function address(value: string) {
  return parseMailbox(value).address;
}

/** Select the transport before submission. A provider timeout can follow
 * acceptance, so a failed API request must never trigger a second SMTP send. */
export function needsMime(input: SendInput, maxBodyLength = 500_000) {
  return !!(
    Object.keys(input.headers ?? {}).length ||
    !input.subject ||
    input.subject.length > 998 ||
    !(input.to.length || input.cc?.length || input.bcc?.length) ||
    (input.html?.length ?? 0) > maxBodyLength ||
    (input.text?.length ?? 0) > maxBodyLength ||
    (!input.html && !input.text) ||
    input.to.length + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) > 50
  );
}

function managedAttachments(files: SendInput['attachments']): MailAttachment[] | undefined {
  if (!files?.length) return;
  const { error } = managedAttachmentUsage(files.map(file => typeof file.content === 'string'
    ? Buffer.byteLength(file.content)
    : Buffer.isBuffer(file.content) ? file.content.length : 0));
  if (error) throw new SendRejected(error);
  const ids = new Set<string>();
  return files.map(file => {
    if (typeof file.filename !== 'string' || !file.filename.trim() ||
        Buffer.byteLength(file.filename) > 255 || /[\\/\x00-\x1f\x7f]/.test(file.filename))
      throw new SendRejected('Invalid attachment filename.');
    // Only accept bytes supplied by the authenticated mailbox, never a file path or URL.
    const data = typeof file.content === 'string' ? Buffer.from(file.content) : file.content;
    if (!Buffer.isBuffer(data) || !data.length || file.path || file.href || file.raw || file.encoding)
      throw new SendRejected('Upload the file content to send an attachment.');
    const contentType = file.contentType || 'application/octet-stream';
    const contentId = file.cid;
    if (contentId) {
      if (!/^[\w.+@-]{1,78}$/.test(contentId) || !/^image\//i.test(contentType) || ids.has(contentId.toLowerCase()))
        throw new SendRejected('Inline images need a unique content ID.');
      ids.add(contentId.toLowerCase());
    }
    return {
      filename: file.filename, contentType, content: data.toString('base64'),
      ...(contentId ? { disposition: 'inline' as const, contentId } : { disposition: 'attachment' as const }),
    };
  });
}

export async function deliverMailboxMessage(smtp: SmtpAuth, imap: ImapAuth, input: SendInput, newsletter?: NewsletterDelivery) {
  const senderDomain = imap.user.toLowerCase().split('@')[1] ?? '';
  const hosted = hostedSendingNamespace();
  const domainSettings = sendingSettings(senderDomain);
  const settings = domainSettings ?? (hosted ? undefined : env.managedSending);
  if (!permitsSendingNamespace(hosted, settings?.namespace))
    throw new SendRejected(
      'Mailbox sending is not enabled for this domain. In the OpenShip Emails dashboard, open Sending and enable mailbox sending.',
    );
  if (newsletter && (!settings || !('apiOrigin' in settings) || !settings.apiOrigin ||
      input.to.length !== 1 || input.cc?.length || input.bcc?.length || !input.messageId))
    throw new SendRejected('Newsletters require the OpenShip Mail API and one recipient per message.');
  if (newsletter && (settings?.namespace ?? null) !== newsletter.workspace)
    throw new SendRejected('The sending workspace changed. Create a new campaign.');
  if (!settings) return sendMail(smtp, input);

  // A send-only domain key authorizes several addresses. Prove the individual
  // mailbox against this installation's trusted IMAP authority before using it.
  const sender = parseMailbox(input.from);
  const from = sender.address.toLowerCase();
  const fromName = sender.name?.trim();
  if (fromName && (Array.from(fromName).length > 128 || /[\p{Cc}\u2028\u2029]/u.test(fromName)))
    throw new SendRejected('Sender name must be a single line of up to 128 characters.');
  if (
    !isPinnedImapHost(imap.host, imap.port) ||
    from !== imap.user.toLowerCase() ||
    from !== smtp.user.toLowerCase()
  ) {
    throw new SendRejected(
      'Managed sending requires the authenticated mailbox on the configured IMAP server.',
    );
  }
  const limit = mailboxLimit.hit(from);
  if (!limit.ok)
    throw new SendingThrottled('Mailbox sending limit reached. Try again in a minute.', limit.retryAfter * 1000);
  const apiOrigin = 'apiOrigin' in settings ? settings.apiOrigin : undefined;
  if (needsMime(input, apiOrigin ? 250_000 : 500_000)) {
    if (hosted || apiOrigin)
      throw new SendRejected('This message requires full MIME delivery. Check the message size and remove custom headers.');
    return sendMail(smtp, input);
  }

  if (hosted && !apiOrigin && input.attachments?.length)
    throw new SendRejected('Reconnect mailbox sending in the OpenShip dashboard to send attachments.');
  const attachments = managedAttachments(input.attachments);
  const references = input.references?.filter(Boolean);
  if ((references?.length ?? 0) > 32 || (references?.join(' ').length ?? 0) > 986)
    throw new SendRejected('This conversation has too many references. Start a new message.');

  try {
    await withImap(imap, async () => undefined);
  } catch {
    throw new SendRejected('Webmail could not authenticate the mailbox before sending. Check the mailbox connection.');
  }
  const messageId = input.messageId ?? `<${randomUUID()}@${from.split('@')[1]}>`;
  const idempotencyKey = createHash('sha256').update(messageId).digest('hex');
  const message = {
    from, ...(fromName ? { fromName } : {}), to: input.to.map(address),
    cc: input.cc?.length ? input.cc.map(address) : undefined,
    bcc: input.bcc?.length ? input.bcc.map(address) : undefined,
    subject: input.subject, text: input.text || undefined, html: input.html || undefined,
    inReplyTo: input.inReplyTo || undefined, references: references?.length ? references : undefined,
    attachments,
  };
  let receipt;
  if (apiOrigin) {
    // Recheck after the asynchronous IMAP authentication, immediately before handoff.
    newsletter?.beforeSubmit();
    const response = await fetch(new URL('/api/mail/send', apiOrigin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { authorization: 'Bearer ' + settings.key, 'content-type': 'application/json' },
      body: JSON.stringify({
        ...message, idempotencyKey,
        ...(newsletter && {
          category: 'marketing', listId: newsletter.listId, unsubscribeUrl: newsletter.unsubscribeUrl,
          metadata: { campaign: newsletter.campaignId },
        }),
      }),
    });
    if (newsletter && response.status >= 400 && response.status < 500) {
      const body = await response.json().catch(() => null);
      const code = body && typeof body === 'object' && 'code' in body ? body.code : undefined;
      if (code === 'mail_marketing_paused')
        throw new SendRejected('Marketing is paused for this workspace. Check Emails → Sending in OpenShip before resuming.');
      if (code === 'mail_marketing_disabled')
        throw new SendRejected('Newsletters are not ready yet. Check your sending plan and verified domain in Emails → Sending. If this continues after 15 minutes, contact OpenShip support.');
      if (code === 'mail_quota_exhausted') throw new SendRejected('Your sending allowance has been used up.');
      // Both rate throttles and mail_marketing_queue_full share the same durable workspace delay.
      if (response.status === 429)
        throw new SendingThrottled('Sending is rate limited.', retryAfterMs(response.headers.get('retry-after')), 'workspace');
      throw new SendRejected('Check marketing access, domain verification and the mailbox sending key before resuming.');
    }
    if (response.status === 413) throw new SendRejected('Message too large. Reduce your attachments and try again.');
    if (response.status === 409) {
      const body = await response.json().catch(() => null);
      if (body && typeof body === 'object' && 'code' in body && body.code === 'mail_direct_keys_active')
        throw new SendRejected('Ask your administrator to switch to the OpenShip API relay and revoke direct sending keys before attaching files.');
      throw new SendRejected('Check your domain and managed sending setup before retrying.');
    }
    if ([400, 401, 403, 422, 429].includes(response.status))
      throw new SendRejected(`OpenShip Mail API declined the submission (HTTP ${response.status}).`);
    if (response.status !== 202) throw new Error(`OpenShip Mail API declined the submission (HTTP ${response.status}).`);
    const parsed = mailReceipt.safeParse(await response.json());
    if (!parsed.success) throw new Error('OpenShip Mail API returned an invalid receipt.');
    receipt = parsed.data;
  } else {
    if (!settings.namespace) throw new SendRejected('Missing managed sending namespace.');
    const client = new Oblien({ token: settings.key });
    try {
      receipt = await client.mail.messages.send(settings.namespace, message, { idempotencyKey });
    } catch (error) {
      if (error instanceof OblienError && [400, 413, 422].includes(error.status ?? 0))
        throw new SendRejected('The provider rejected the message. Check file sizes, file types and reply headers.');
      throw error;
    }
  }
  if (['failed', 'suppressed', 'bounced', 'complained'].includes(receipt.state))
    throw new RecipientRejected('The sending provider rejected this message.');
  return newsletter ? { messageId, receipt: receipt.id } : { messageId };
}
