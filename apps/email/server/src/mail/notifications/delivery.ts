import { z } from 'zod';
import { env } from '../../env';
import {
  assertPublicUrlLiteral,
  chatRequest,
  safeFetch,
  telegramChat,
  telegramToken,
  telegramTopic,
  validChatWebhook,
  webhookHeaders,
} from '../../lib/notification-channels';
import { safeUrl } from '../agent-origin';
import { mailHostingPlacement } from '../sending-settings';
import type { MailboxIdentity } from '../identity';

function publicWebhook(value: string) {
  if (!safeUrl(value) || new URL(value).port) return false;
  try {
    assertPublicUrlLiteral(value);
    return true;
  } catch {
    return false;
  }
}

const chatUrl = (kind: 'slack' | 'discord') =>
  z
    .string()
    .trim()
    .max(512)
    .refine((value) => validChatWebhook(kind, value), 'Enter an incoming webhook URL.');

export const destination = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('slack'), webhookUrl: chatUrl('slack') }),
  z.strictObject({ kind: z.literal('discord'), webhookUrl: chatUrl('discord') }),
  z.strictObject({
    kind: z.literal('telegram'),
    botToken: z.string().trim().max(150).regex(telegramToken),
    chatId: z.string().trim().max(64).regex(telegramChat),
    messageThreadId: z.string().trim().max(12).regex(telegramTopic).optional(),
  }),
  z.strictObject({
    kind: z.literal('webhook'),
    url: z.string().trim().max(2048).refine(publicWebhook, 'Enter a public HTTPS URL.'),
    hmacSecret: z.string().min(16).max(256).optional(),
  }),
]);
export type Destination = z.infer<typeof destination>;

// A managed installation waiting for its control-plane binding is not a
// standalone server. Never infer a dedicated placement from a client flag.
export function allowsWebhook(mailbox: MailboxIdentity) {
  const placement = mailHostingPlacement();
  if (placement === 'standalone') return !env.sendingAdminToken;
  return (
    placement === 'dedicated' &&
    mailbox.imapHost.toLowerCase() === env.DEFAULT_IMAP_HOST?.toLowerCase() &&
    mailbox.imapPort === env.DEFAULT_IMAP_PORT
  );
}

type Alert = { id: string; count: number; at: number };

// Only fixed copy and a count leave the mailbox. Never forward headers, filters,
// user-supplied labels or the provider's response (which may echo credentials).
export async function deliver(mailbox: MailboxIdentity, target: Destination, alert?: Alert) {
  const title = alert ? 'New mail' : 'OpenShip Mail test';
  const url = env.MAIL_PUBLIC_URL;
  const inbox =
    url && safeUrl(url) && url.startsWith('https://') ? new URL('/mail/inbox', url).href : undefined;
  const body = alert
    ? [alert.count === 1 ? 'You have a new message.' : `You have ${alert.count} new messages.`, inbox]
        .filter(Boolean)
        .join('\n')
    : 'This channel can receive new mail notifications.';
  const options = { method: 'POST', timeoutMs: 8_000, maxBodyBytes: 64 * 1024 };
  if (target.kind === 'webhook') {
    if (!allowsWebhook(mailbox)) throw new Error('Channel unavailable');
    const payload = JSON.stringify({
      id: alert?.id ?? crypto.randomUUID(),
      category: alert ? 'mail.received' : 'test',
      createdAt: new Date(alert?.at ?? Date.now()).toISOString(),
      payload: { count: alert?.count ?? 0, message: body },
    });
    const response = await safeFetch(target.url, {
      ...options,
      headers: webhookHeaders(payload, target.hmacSecret),
      body: payload,
    });
    if (!response.ok) throw new Error('Webhook rejected');
    return;
  }
  const request = chatRequest(target, { title, body }, new Date(alert?.at ?? Date.now()));
  const response = await safeFetch(request.url, {
    ...options,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request.payload),
  });
  if (
    !response.ok ||
    (target.kind === 'telegram' && ((await response.json()) as { ok?: boolean })?.ok !== true)
  )
    throw new Error('Notification rejected');
}
