import { createHmac } from "node:crypto";

/* ─── Chat-webhook payload builders ───────────────────────────────────────── */

// Slack Block Kit caps a `section` text object at 3000 characters and a
// `header` plain_text at 150; a Discord embed caps `title` at 256 and
// `description` at 4096.
const SLACK_HEADER_LIMIT = 150;
const SLACK_SECTION_LIMIT = 3000;
const DISCORD_TITLE_LIMIT = 256;
const DISCORD_DESCRIPTION_LIMIT = 4096;

// The Slack section body is wrapped in a ```…``` code fence — reserve its width
// so the wrapped text still fits SLACK_SECTION_LIMIT.
const SLACK_CODE_FENCE_OVERHEAD = "```\n".length + "\n```".length;

/** Clamp `text` to `max` characters, marking a cut with a trailing ellipsis. */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

interface SlackMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

/** Slack incoming-webhook payload for a rendered message, clamped to Slack's
 *  block-text limits. */
export function buildSlackMessage(input: { title: string; body: string }): SlackMessage {
  const title = truncate(input.title, SLACK_HEADER_LIMIT);
  const body = truncate(input.body, SLACK_SECTION_LIMIT - SLACK_CODE_FENCE_OVERHEAD);
  return {
    text: title,
    blocks: [
      { type: "header", text: { type: "plain_text", text: title } },
      { type: "section", text: { type: "mrkdwn", text: "```\n" + body + "\n```" } },
    ],
  };
}

interface DiscordMessage {
  username: string;
  avatar_url: string;
  embeds: Array<Record<string, unknown>>;
}

/** Discord webhook payload (single embed) for a rendered message, clamped to
 *  Discord's embed title/description limits. */
export function buildDiscordMessage(input: {
  title: string;
  body: string;
  timestamp: string;
}): DiscordMessage {
  return {
    username: "Openship",
    avatar_url: "https://openship.io/favicon.ico",
    embeds: [
      {
        title: truncate(input.title, DISCORD_TITLE_LIMIT),
        description: truncate(input.body, DISCORD_DESCRIPTION_LIMIT),
        color: 0x3b82f6,
        timestamp: input.timestamp,
      },
    ],
  };
}

// Telegram caps sendMessage `text` at 4096 characters.
const TELEGRAM_TEXT_LIMIT = 4096;

/**
 * Escape the three characters Telegram's HTML parse mode reserves.
 * Telegram decodes `&`/`<`/`>` entities only, and an
 * unescaped one anywhere in the text 400s the ENTIRE send — so a repo named
 * `foo & bar` or a log line containing `<nil>` would silently drop every alert.
 */
function escapeTelegramHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** `parse_mode: "HTML"` text for a rendered message, bold headline + body,
 *  clamped to Telegram's limit. */
export function buildTelegramText(input: { title: string; body: string }): string {
  const head = `<b>${escapeTelegramHtml(input.title)}</b>`;
  const body = escapeTelegramHtml(input.body);
  const text = body ? `${head}\n\n${body}` : head;
  if (text.length <= TELEGRAM_TEXT_LIMIT) return text;
  // Slicing already-escaped text can land inside an entity ("…&am"), which
  // Telegram rejects outright — drop a dangling one before the ellipsis.
  return `${text.slice(0, TELEGRAM_TEXT_LIMIT - 1).replace(/&[a-z]*$/, "")}…`;
}

/** Stateless provider adapters. The caller owns channel authorization, storage and egress policy. */
export type ChatDestination =
  | { kind: "telegram"; botToken: string; chatId: string; messageThreadId?: string }
  | { kind: "slack" | "discord"; webhookUrl: string };

// Existing operator integrations can use Slack workflows and Discord URL
// options. Personal channels accept only the incoming message endpoints.
export function validChatWebhook(
  kind: "slack" | "discord",
  url: string,
  mode: "provider" | "incoming" = "incoming",
) {
  const pattern = kind === "slack"
    ? /^https:\/\/hooks\.slack\.com\//
    : /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\//;
  const prefix = url.match(pattern)?.[0];
  if (!prefix) return false;
  if (mode === "provider") return true;
  const path = url.slice(prefix.length);
  return kind === "slack"
    ? /^services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(path)
    : /^\d+\/[\w-][\w.-]*(?:\?thread_id=\d+)?$/.test(path);
}

export const telegramToken = /^\d{4,}:[A-Za-z0-9_-]{20,}$/;
export const telegramChat = /^(?:-?\d+|@[A-Za-z][A-Za-z0-9_]{4,})$/;
export const telegramTopic = /^\d+$/;

export function chatRequest(
  destination: ChatDestination,
  message: { title: string; body: string },
  createdAt = new Date(),
) {
  if (destination.kind === "telegram") {
    return {
      url: `https://api.telegram.org/bot${destination.botToken}/sendMessage`,
      payload: {
        chat_id: destination.chatId,
        text: buildTelegramText(message),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(destination.messageThreadId && { message_thread_id: Number(destination.messageThreadId) }),
      },
    };
  }
  const timestamp = (Number.isNaN(createdAt.getTime()) ? new Date() : createdAt).toISOString();
  return {
    url: destination.webhookUrl,
    payload: destination.kind === "slack"
      ? buildSlackMessage(message)
      : buildDiscordMessage({ ...message, timestamp }),
  };
}

export function webhookHeaders(body: string, secret?: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "User-Agent": "Openship-Webhook/1.0",
    ...(secret && {
      "X-Openship-Signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    }),
  };
}
