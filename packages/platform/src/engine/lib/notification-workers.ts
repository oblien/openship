/**
 * Notification channel workers.
 *
 * Each channel kind owns its own worker function. The runner loop
 * (runNotificationDeliveryLoop below) polls `notification_delivery`
 * for queued rows and dispatches each one to the worker for its
 * channel kind.
 *
 * Worker contract:
 *   - Input: the delivery row + its resolved channel
 *   - Output: throw on failure (the runner marks it failed/queued for retry)
 *            return normally on success (runner marks sent)
 *
 * The runner handles retry policy uniformly so each worker stays simple.
 */

import {
  providerFailureMessage,
  observedAllSettled,
  reportError,
  reportCaughtError as observeCaughtError,
  diagnostics as errorDiagnostics,
} from "@repo/core/diagnostics";
import { createHmac } from "node:crypto";
import { repos, type NotificationChannel, type NotificationDelivery } from "@repo/db";
import { CLOUD_MAIL_UNAVAILABLE, sendMail } from "@repo/platform/engine/lib/mail";
import { isSaasDeployment } from "../config/saas-deployment";
import { decrypt, encrypt } from "@repo/platform/engine/lib/encryption";
import { findCategory, headlineForEventType } from "@repo/platform/engine/lib/notification-categories";
import { env } from "@repo/platform/engine/config/env";
import { safeFetch } from "@repo/platform/engine/lib/safe-fetch";
import { trackBackgroundWork } from "./background-work";
import {
  buildXPostText,
  xChannelLock,
  postToX,
  refreshXTokens,
  X_REFRESH_SKEW_MS,
  XProviderError,
  type XChannelConfig,
} from "@repo/platform/engine/lib/notification-x";
import { canReceiveNotification } from "./notification-access";
import { notificationPreferenceAllows } from "./notification-preferences";

/* ─── Render helpers ─────────────────────────────────────────────────────── */

interface RenderedMessage {
  /** Short headline shown in inbox previews + email subject. */
  title: string;
  /** Body text. Plain text — workers wrap it for their format. */
  body: string;
}

interface NotificationField {
  label: string;
  value: string;
  kind?: "url" | "error" | "logs";
}

/** One content definition for all channel formats, including HTML and plaintext. */
function notificationContent(delivery: NotificationDelivery) {
  const cat = findCategory(delivery.category);
  const payload = (delivery.payload ?? {}) as Record<string, unknown>;
  const own =
    typeof payload.eventType === "string" ? headlineForEventType(payload.eventType) : undefined;
  const fields: NotificationField[] = [];

  if (payload.projectName) fields.push({ label: "Project", value: String(payload.projectName) });
  if (payload.serviceName) fields.push({ label: "Service", value: String(payload.serviceName) });
  if (payload.policyName || payload.policyId) {
    fields.push({ label: "Policy", value: String(payload.policyName ?? payload.policyId) });
  }
  if (payload.destinationName || payload.destinationId) {
    fields.push({
      label: "Destination",
      value: String(payload.destinationName ?? payload.destinationId),
    });
  }
  if (payload.jobName || payload.label) {
    fields.push({ label: "Job", value: String(payload.jobName ?? payload.label) });
  }
  if (payload.workflowName) fields.push({ label: "Workflow", value: String(payload.workflowName) });
  if (payload.runNumber) fields.push({ label: "Run", value: String(payload.runNumber) });
  if (payload.branch) fields.push({ label: "Branch", value: String(payload.branch) });
  if (payload.commitSha)
    fields.push({ label: "Commit", value: String(payload.commitSha).slice(0, 8) });
  if (payload.url) fields.push({ label: "URL", value: String(payload.url), kind: "url" });
  if (payload.exitCode !== undefined && payload.exitCode !== null) {
    fields.push({ label: "Exit Code", value: String(payload.exitCode) });
  }
  if (payload.errorMessage)
    fields.push({ label: "Error", value: String(payload.errorMessage), kind: "error" });
  if (payload.durationMs !== undefined && payload.durationMs !== null) {
    fields.push({ label: "Duration", value: `${Math.round(Number(payload.durationMs) / 1000)}s` });
  }
  if (payload.resourceId) {
    fields.push({
      label: "Resource",
      value: `${payload.resourceType ?? "resource"} (${payload.resourceId})`,
    });
  }
  if (payload.logExcerpt)
    fields.push({ label: "Logs", value: String(payload.logExcerpt).trim(), kind: "logs" });

  return {
    title: own?.title ?? cat?.label ?? delivery.category,
    description: own?.description ?? cat?.description,
    message: payload.message ? String(payload.message) : undefined,
    fields,
  };
}

/** Shared plaintext output for email, chat, webhooks and in-app notifications. */
export function renderMessage(delivery: NotificationDelivery): RenderedMessage {
  const { title, description, message, fields } = notificationContent(delivery);
  return {
    title,
    body: [
      ...[description, message].filter(Boolean),
      ...fields.map(
        (field) => `${field.label}:${field.kind === "logs" ? "\n" : " "}${field.value}`,
      ),
    ].join("\n"),
  };
}

/** Payloads can contain arbitrary text; only HTTP(S) application URLs become links. */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** Build rich HTML for an email notification, separating metadata and raw logs. */
export function renderEmailHtml(delivery: NotificationDelivery): string {
  const { title, description, message, fields } = notificationContent(delivery);
  const metaRows = fields.filter((field) => field.kind !== "error" && field.kind !== "logs");
  const parts: string[] = [];

  // Header banner / title
  parts.push(
    `<div style="margin-bottom:16px;">` +
      `<h2 style="margin:0 0 8px;font-size:18px;font-weight:600;color:#111;">${escapeHtml(title)}</h2>` +
      (description
        ? `<p style="margin:0 0 8px;color:#4b5563;font-size:14px;line-height:1.5;">${escapeHtml(description)}</p>`
        : "") +
      (message
        ? `<p style="margin:0;font-size:15px;font-weight:500;color:#1f2937;line-height:1.5;white-space:pre-wrap;">${escapeHtml(message)}</p>`
        : "") +
      `</div>`,
  );

  // Metadata table
  if (metaRows.length > 0) {
    const rowsHtml = metaRows
      .map((row) => {
        const val =
          row.kind === "url" && isHttpUrl(row.value)
            ? `<a href="${escapeHtml(row.value)}" style="color:#2563eb;text-decoration:none;">${escapeHtml(row.value)}</a>`
            : escapeHtml(row.value);
        return `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top;">${escapeHtml(row.label)}:</td><td style="padding:4px 0;color:#111827;font-size:13px;word-break:break-all;">${val}</td></tr>`;
      })
      .join("");
    parts.push(
      `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:16px 0;border-collapse:collapse;">${rowsHtml}</table>`,
    );
  }

  for (const field of fields.filter((field) => field.kind === "error" || field.kind === "logs")) {
    parts.push(
      `<div style="margin-top:16px;">` +
        `<div style="font-size:13px;font-weight:600;color:#374151;margin-bottom:6px;">${field.kind === "error" ? "Error / Logs" : "Logs"}:</div>` +
        `<pre style="margin:0;padding:12px;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,'Liberation Mono','Courier New',monospace;font-size:12px;line-height:1.45;color:#1f2937;overflow-x:auto;white-space:pre-wrap;word-break:break-all;">${escapeHtml(field.value)}</pre>` +
        `</div>`,
    );
  }

  return (
    `<!DOCTYPE html>` +
    `<html lang="en">` +
    `<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width" /></head>` +
    `<body style="margin:0;padding:20px;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111;">` +
    `<div style="max-width:600px;margin:0 auto;">` +
    parts.join("") +
    `</div>` +
    `</body>` +
    `</html>`
  );
}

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
 * Escape the three characters Telegram's HTML parse mode reserves. Not the same
 * job as `escapeHtml` below: Telegram decodes `&`/`<`/`>` entities only, and an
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

/* ─── Channel workers ─────────────────────────────────────────────────────── */

/** Only messages authored in this module cross the notification boundary. */
class NotificationDeliveryError extends Error {}
class PermanentNotificationError extends NotificationDeliveryError {}

async function sendEmail(
  delivery: NotificationDelivery,
  channel: NotificationChannel,
): Promise<void> {
  const config = channel.config as { address?: string; accountEmail?: boolean };
  if (!config?.address) {
    throw new NotificationDeliveryError("Email channel has no address configured");
  }

  if (config.accountEmail || channel.id.startsWith("nch_account_email_")) {
    const account = await repos.user.findById(delivery.userId);
    if (!account?.emailVerified || account.email !== config.address) throw new PermanentNotificationError("Account email is no longer verified");
  }
  const { title, body } = renderMessage(delivery);
  const delivered = await sendMail({
    to: config.address,
    subject: `[Openship] ${title}`,
    text: body,
    html: renderEmailHtml(delivery),
    // The one-off channel test uses a synthetic ID shared by all test sends.
    ...(isSaasDeployment && delivery.id !== "test"
      ? { messageId: `<notification-${delivery.id}@openship.io>` }
      : {}),
    organizationId: delivery.organizationId,
  });
  // THROW when nothing could carry it. `sendMail` only warns on an empty transport
  // chain, so ignoring its result meant this worker returned normally and the delivery
  // was marked SENT having delivered nothing. Worse, `POST /channels/:id/test` flips a
  // channel to `verified` whenever the send doesn't throw — so an instance with no SMTP
  // produced a channel that looked verified and working and had never delivered once.
  //
  // Throwing is exactly right here: this worker's contract is "throw = retry", so the
  // alert is retried and the reason lands in the delivery row's lastError, and the test
  // endpoint's catch now refuses to verify the channel.
  if (!delivered) {
    throw new NotificationDeliveryError(
      isSaasDeployment
        ? CLOUD_MAIL_UNAVAILABLE
        : "No email transport is configured on this instance, so the message could not be " +
          "sent. Configure SMTP in Settings → Email.",
    );
  }
}

async function sendWebhook(
  delivery: NotificationDelivery,
  channel: NotificationChannel,
): Promise<void> {
  const config = channel.config as { url?: string; hmacSecret?: string };
  if (!config?.url) {
    throw new NotificationDeliveryError("Webhook channel has no URL configured");
  }

  const payload = (delivery.payload ?? {}) as Record<string, unknown>;
  const body = JSON.stringify({
    id: delivery.id,
    category: delivery.category,
    organizationId: delivery.organizationId,
    resourceType: payload.resourceType ?? null,
    resourceId: payload.resourceId ?? null,
    payload,
    createdAt: delivery.createdAt,
  });

  // HMAC signature so the receiver can verify the request came from
  // Openship. The secret is set when the user creates the channel and
  // stored encrypted in channel.config — we sign the raw body.
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Openship-Webhook/1.0",
  };
  if (config.hmacSecret) {
    // The secret is encrypt()'d at storage time (see
    // notifications.controller sanitizeChannelConfig). Decrypt before
    // signing — otherwise we sign with ciphertext and the receiver's
    // HMAC verify always fails.
    const secret = decrypt(config.hmacSecret);
    const sig = createHmac("sha256", secret).update(body).digest("hex");
    headers["X-Openship-Signature-256"] = `sha256=${sig}`;
  }

  // SSRF-safe delivery: safeFetch resolves once, pins the validated IP (closes
  // the DNS-rebind window a validate-then-fetch leaves open), preserves SNI/Host,
  // and never follows a 3xx into the internal network (maxRedirects defaults to 0,
  // so a 3xx is non-2xx → thrown). It is the ONLY gate here — a literal pre-check
  // would be strictly weaker (no DNS pin) and, being unconditional, silently made
  // the two opt-ins below dead code. Multi-tenant (CLOUD_MODE) always rejects
  // internal targets; a single-tenant box can opt into its own LAN with
  // NOTIFY_WEBHOOK_ALLOW_INTERNAL.
  const allowPrivate = !env.CLOUD_MODE && env.NOTIFY_WEBHOOK_ALLOW_INTERNAL;
  // Plaintext http is only for that LAN opt-in: a receiver on the box's own
  // network has no usable cert, but a public destination must never get the
  // payload (and its HMAC) in cleartext.
  const res = await safeFetch(config.url, {
    method: "POST",
    headers,
    body,
    timeoutMs: 10_000,
    allowHttp: allowPrivate,
    allowPrivate,
  });
  if (!res.ok) {
    throw new NotificationDeliveryError(providerFailureMessage({ status: res.status }, "Webhook delivery failed"));
  }
}

async function sendInApp(_delivery: NotificationDelivery): Promise<void> {
  // In-app delivery is "done" the moment the delivery row exists — the
  // dashboard reads notification_delivery directly for the bell-icon
  // inbox. The runner will mark this as sent immediately on return.
}

async function sendDiscord(
  delivery: NotificationDelivery,
  channel: NotificationChannel,
): Promise<void> {
  const config = channel.config as { webhookUrl?: string };
  if (!config?.webhookUrl) {
    throw new NotificationDeliveryError("Discord channel has no webhook URL configured");
  }

  // Webhook URL is encrypted at storage time.
  const webhookUrl = decrypt(config.webhookUrl);

  const { title, body } = renderMessage(delivery);
  // Guard the embed timestamp: a missing/invalid createdAt (e.g. a synthetic test
  // delivery) makes `new Date(...).toISOString()` throw "Invalid time value" — the
  // reported Discord "invalid time" error. Fall back to now.
  const at = delivery.createdAt ? new Date(delivery.createdAt) : new Date();
  const discordPayload = buildDiscordMessage({
    title,
    body,
    timestamp: (Number.isNaN(at.getTime()) ? new Date() : at).toISOString(),
  });

  // SSRF-safe: pin the resolved IP and never follow a redirect, like the other
  // webhook workers. Discord's host is fixed so this is defense-in-depth, but it
  // removes the last raw-fetch redirect-follower on the delivery path.
  const allowPrivate = !env.CLOUD_MODE && env.NOTIFY_WEBHOOK_ALLOW_INTERNAL;
  const res = await safeFetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(discordPayload),
    timeoutMs: 10_000,
    allowPrivate,
  });
  if (!res.ok) {
    throw new NotificationDeliveryError(providerFailureMessage({ status: res.status }, "Discord webhook delivery failed"));
  }
}

async function sendSlack(
  delivery: NotificationDelivery,
  channel: NotificationChannel,
): Promise<void> {
  const config = channel.config as { webhookUrl?: string; channelName?: string };
  if (!config?.webhookUrl) {
    throw new NotificationDeliveryError("Slack channel has no webhook URL configured");
  }

  // The webhook URL is encrypt()'d at storage time. Decrypt before
  // POSTing — sending ciphertext to fetch() would fail URL parsing.
  const webhookUrl = decrypt(config.webhookUrl);

  const { title, body } = renderMessage(delivery);
  const slackPayload = buildSlackMessage({ title, body });

  // SSRF-safe: the Slack (or compatible) webhook URL is user-configured, so pin
  // the resolved IP just like the generic webhook path.
  const allowPrivate = !env.CLOUD_MODE && env.NOTIFY_WEBHOOK_ALLOW_INTERNAL;
  const res = await safeFetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(slackPayload),
    timeoutMs: 10_000,
    allowPrivate,
  });
  if (!res.ok) {
    throw new NotificationDeliveryError(providerFailureMessage({ status: res.status }, "Slack webhook delivery failed"));
  }
}

async function sendMSTeams(
  delivery: NotificationDelivery,
  channel: NotificationChannel,
): Promise<void> {
  const config = channel.config as { webhookUrl?: string };
  if (!config?.webhookUrl) {
    throw new NotificationDeliveryError("Microsoft Teams channel has no webhook URL configured");
  }

  // Webhook URL is encrypted at storage time.
  const webhookUrl = decrypt(config.webhookUrl);

  const { title, body } = renderMessage(delivery);
  // Adaptive Card in the "message" envelope — the shape accepted by both
  // Power Automate Workflows and legacy Office 365 connectors.
  const teamsPayload = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          // 1.2 is the highest card version legacy connectors render; the
          // card only uses 1.0-level elements so nothing is lost.
          version: "1.2",
          body: [
            { type: "TextBlock", text: title, weight: "Bolder", size: "Medium", wrap: true },
            { type: "TextBlock", text: body, wrap: true },
          ],
        },
      },
    ],
  };

  // SSRF-safe: the Teams webhook URL is user-configured. Creation-time
  // validation restricts the host to *.environment.api.powerplatform.com /
  // *.logic.azure.com / *.webhook.office.com, but an attacker-provisioned
  // Azure Logic App or Power Automate workflow passes that suffix check and can
  // 302-redirect the server-side POST into the internal network / metadata IP.
  // So pin the resolved IP and never follow a redirect (maxRedirects defaults to
  // 0 → a 3xx is non-2xx → thrown), exactly like the Slack/webhook workers.
  const allowPrivate = !env.CLOUD_MODE && env.NOTIFY_WEBHOOK_ALLOW_INTERNAL;
  const res = await safeFetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(teamsPayload),
    timeoutMs: 10_000,
    allowPrivate,
  });
  // Note: Power Automate Workflows respond 202 even when the flow fails
  // downstream — a 2xx means "accepted", not "delivered".
  if (!res.ok) {
    throw new NotificationDeliveryError(providerFailureMessage({ status: res.status }, "Microsoft Teams webhook delivery failed"));
  }
}

async function sendTelegram(
  delivery: NotificationDelivery,
  channel: NotificationChannel,
): Promise<void> {
  const config = channel.config as {
    botToken?: string;
    chatId?: string;
    messageThreadId?: string;
  };
  if (!config?.botToken) throw new NotificationDeliveryError("Telegram channel has no bot token configured");
  if (!config?.chatId) throw new NotificationDeliveryError("Telegram channel has no chat ID configured");

  // Bot token is encrypted at storage time.
  const botToken = decrypt(config.botToken);

  const { title, body } = renderMessage(delivery);
  const payload: Record<string, unknown> = {
    chat_id: config.chatId,
    text: buildTelegramText({ title, body }),
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  // Forum topic, when the channel points at one thread of a supergroup.
  if (config.messageThreadId) payload.message_thread_id = Number(config.messageThreadId);

  // The host is fixed (api.telegram.org), so unlike the user-URL workers there's
  // no allowPrivate escape hatch to honor — still routed through safeFetch for
  // the IP pin, the redirect refusal and the timeout.
  // The shared channel error boundary exposes approved summaries and codes
  // for transport failures; response bodies never become public error text.
  const res = await safeFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    timeoutMs: 10_000,
  });
  if (!res.ok) {
    throw new NotificationDeliveryError(providerFailureMessage({ status: res.status }, "Telegram delivery failed"));
  }
  const raw = await res.text().catch((diagnosticFailure) => {
    observeCaughtError(providerFailureMessage(diagnosticFailure, "The Telegram response could not be read"), "platform/engine/lib/notification-workers");
    return "";
  });
  // Telegram answers HTTP 200 with `{ok:false, description}` for the most common
  // misconfigurations (bot never started by the user, kicked from the group, bad
  // chat id). Checking only the status would mark those delivered — and, worse,
  // flip the channel to `verified`.
  let parsed: { ok?: boolean; error_code?: number } | null = null;
  try {
    parsed = JSON.parse(raw) as { ok?: boolean; error_code?: number };
  } catch {
    return; // 200 with an unparseable body: accept rather than retry forever.
  }
  if (parsed && parsed.ok === false) {
    throw new NotificationDeliveryError(
      providerFailureMessage({ status: parsed.error_code }, "Telegram rejected the message. Check the bot’s chat access and permissions"),
    );
  }
}

/** Public-safe post content: no error text, logs, commits or resource ids. */
export function buildXPost(delivery: NotificationDelivery): string {
  const { title, description, message } = notificationContent(delivery);
  const payload = (delivery.payload ?? {}) as Record<string, unknown>;
  // Delivery messages and deep links can contain incident details, IDs or signed URLs.
  const url = typeof payload.url === "string" && URL.canParse(payload.url) ? new URL(payload.url) : undefined;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  return buildXPostText({
    title,
    message: delivery.category === "test" ? message : description,
    project: str(payload.projectName),
    service: str(payload.serviceName),
    url: url && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : undefined,
  });
}

function xFailure(error: unknown): NotificationDeliveryError {
  if (error instanceof XProviderError) {
    const message = providerFailureMessage({ status: error.status }, error.message);
    return error.permanent ? new PermanentNotificationError(message) : new NotificationDeliveryError(message);
  }
  return new NotificationDeliveryError(providerFailureMessage(error, "X delivery failed"));
}

/**
 * A usable access token for the channel, refreshing it when it is about to
 * expire. X rotates the refresh token on every use, so two concurrent
 * refreshes would burn each other's grant: the refresh runs under a
 * per-channel lock, re-reads the row inside it, and swaps the config only if
 * nobody changed it meanwhile. The caller's `channel.config` is updated in
 * place so the test endpoint's verify-if-unchanged check sees the new tokens.
 */
async function xAccessToken(channel: NotificationChannel): Promise<string> {
  const current = channel.config as XChannelConfig;
  if (!current?.accessToken || !current.refreshToken) {
    throw new PermanentNotificationError("X channel is not connected to an account");
  }
  const fresh = (cfg: XChannelConfig) =>
    !!cfg.expiresAt && Date.parse(cfg.expiresAt) - Date.now() > X_REFRESH_SKEW_MS;
  if (fresh(current)) return decrypt(current.accessToken);

  return xChannelLock(channel.id).run(async () => {
    const row = await repos.notificationChannel.findById(channel.id);
    const cfg = row?.config as XChannelConfig | undefined;
    if (!row || !cfg?.accessToken || !cfg.refreshToken) {
      throw new PermanentNotificationError("X channel is not connected to an account");
    }
    if (cfg.accountId !== current.accountId || (channel.verified && (!row.verified || !row.enabled))) {
      throw new PermanentNotificationError("X channel changed before delivery");
    }
    if (fresh(cfg)) {
      channel.config = row.config;
      return decrypt(cfg.accessToken);
    }
    let tokens;
    try {
      tokens = await refreshXTokens(decrypt(cfg.refreshToken));
    } catch (error) {
      throw xFailure(error);
    }
    const next: XChannelConfig = {
      ...cfg,
      accessToken: encrypt(tokens.accessToken),
      refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : cfg.refreshToken,
      expiresAt: new Date(Date.now() + tokens.expiresInSeconds * 1000).toISOString(),
    };
    const saved = await repos.notificationChannel.replaceConfigIfUnchanged(row, next as Record<string, unknown>);
    if (!saved) throw new NotificationDeliveryError("X channel changed while its token was refreshed");
    channel.config = saved.config;
    return tokens.accessToken;
  });
}

async function sendX(delivery: NotificationDelivery, channel: NotificationChannel): Promise<void> {
  const accessToken = await xAccessToken(channel);
  let text = buildXPost(delivery);
  // X refuses identical posts from one account, so repeated tests need a unique suffix.
  if (delivery.category === "test") text = `${text} (${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC)`;
  try {
    await postToX(accessToken, text);
  } catch (error) {
    throw xFailure(error);
  }
}

/* ─── Worker registry ─────────────────────────────────────────────────────── */

const WORKERS: Record<
  string,
  (delivery: NotificationDelivery, channel: NotificationChannel) => Promise<void>
> = {
  email: sendEmail,
  webhook: sendWebhook,
  in_app: sendInApp,
  slack: sendSlack,
  discord: sendDiscord,
  msteams: sendMSTeams,
  telegram: sendTelegram,
  x: sendX,
};

/**
 * Send a one-off TEST notification to a channel, reusing the exact per-kind
 * worker — so a passing test proves real delivery works. The verify endpoint
 * gates channel `verified` on this. Throws on failure (the caller surfaces it).
 */
export async function sendTestToChannel(channel: NotificationChannel): Promise<void> {
  const worker = WORKERS[channel.kind];
  if (!worker) throw new NotificationDeliveryError("This notification channel type is not supported");
  const testDelivery = {
    id: "test",
    userId: channel.userId,
    category: "test",
    createdAt: new Date(),
    payload: {
      message: "Openship test notification — this channel is configured correctly.",
    },
  } as unknown as NotificationDelivery;
  try { await worker(testDelivery, channel); }
  catch (error) {
    // The caller receives an approved summary, never provider text or payloads.
    throw new Error(notificationErrorMessage(error));
  }
}

function notificationErrorMessage(error: unknown): string {
  return error instanceof NotificationDeliveryError
    ? error.message : providerFailureMessage(error, "Notification delivery failed");
}

/* ─── Runner loop ─────────────────────────────────────────────────────────── */

const MAX_ATTEMPTS = 5;

/**
 * Process all currently-queued deliveries. Called by a periodic timer
 * (started in app.ts boot) every few seconds. Each invocation claims a
 * batch of queued rows, sends them concurrently, and marks the results.
 *
 * Retry policy:
 *   - Transient failures: ordinary notices have MAX_ATTEMPTS; durable credit
 *     alerts retry with persisted backoff. A renewable lease recovers a lost
 *     worker or database acknowledgment without waiting for an API restart.
 *   - Lost access or deleted/disabled/unverified channels fail permanently.
 */
async function deliverQueuedNotifications(): Promise<void> {
  const queued = await repos.notificationDelivery.claimQueued(25).catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/notification-workers"); return []; });
  if (queued.length === 0) return;

  const settled = await observedAllSettled(
    queued.map(async (delivery) => {
      let channel: NotificationChannel | undefined;
      const attempt = delivery.attempts + 1;
      let renewal: Promise<unknown> | undefined;
      const heartbeat = setInterval(() => {
        renewal ??= repos.notificationDelivery.renewLease(delivery.id, attempt)
          .catch((diagnosticFailure) => { observeCaughtError(diagnosticFailure, "platform/engine/lib/notification-workers"); return false; }).finally(() => { renewal = undefined; });
      }, 20_000);
      heartbeat.unref?.();
      try {
        // Resolve channel — null channelId means the subscription pointed
        // at a now-deleted channel. Mark failed permanently.
        if (!delivery.channelId) {
          await repos.notificationDelivery.markFailed(delivery.id, "Channel deleted", false, attempt);
          return;
        }
        channel = await repos.notificationChannel.findById(delivery.channelId);
        if (!channel) {
          await repos.notificationDelivery.markFailed(delivery.id, "Channel not found", false, attempt);
          return;
        }
        if (channel.userId !== delivery.userId || !channel.enabled || !channel.verified ||
            !(await canReceiveNotification(delivery.userId, delivery.organizationId, delivery)) ||
            !(await notificationPreferenceAllows(delivery.userId, delivery.organizationId, delivery.category, channel))) {
          await repos.notificationDelivery.markFailed(delivery.id, "Channel or recipient access is no longer available", false, attempt);
          return;
        }

        const worker = WORKERS[channel.kind];
        if (!worker) {
          await repos.notificationDelivery.markFailed(
            delivery.id,
            "This notification channel type is not supported",
            false,
            attempt,
          );
          return;
        }

        if (!(await repos.notificationDelivery.renewLease(delivery.id, attempt))) return;
        await worker(delivery, channel);
        await repos.notificationDelivery.markSent(delivery.id, attempt);
        await repos.notificationChannel.touchLastDelivered(channel.id).catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "platform/engine/lib/notification-workers");
        });
      } catch (err) {
        const message = channel ? notificationErrorMessage(err) : "Notification lookup temporarily unavailable";
        const retry = !(err instanceof PermanentNotificationError) &&
          ((delivery.payload as { durable?: boolean })?.durable === true || attempt < MAX_ATTEMPTS);
        await repos.notificationDelivery.markFailed(delivery.id, message, retry, attempt);
        reportError(message, {
          source: "worker", kind: "background", component: "notification-delivery",
          operation: "notifications.deliver", resourceType: "notification_delivery", resourceId: delivery.id,
          userId: delivery.userId, organizationId: delivery.organizationId ?? undefined,
          attempt, retryable: retry, severity: retry ? "warn" : "error", handled: true,
        });
      } finally {
        clearInterval(heartbeat);
        await renewal;
      }
    }), "platform/engine/lib/notification-workers",
  );
  const failures = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Notification delivery state could not be recorded");
}

let runnerInterval: ReturnType<typeof setInterval> | null = null;
let runnerFlight: Promise<void> | undefined;

/** Coalesce overlapping ticks and retain ownership until every accepted send settles. */
export function processQueuedNotifications(): Promise<void> {
  return runnerFlight ??= trackBackgroundWork(deliverQueuedNotifications()).finally(() => { runnerFlight = undefined; });
}

/** Start the periodic runner. Called from app.ts boot. */
export function startNotificationRunner(intervalMs = 5000): void {
  if (runnerInterval) return;
  runnerInterval = setInterval(() => {
    void processQueuedNotifications().catch((err) =>
      errorDiagnostics.error("platform/engine/lib/notification-workers", "[notification] runner tick failed:", err),
    );
  }, intervalMs);
  runnerInterval.unref?.();
}

export async function stopNotificationRunner(): Promise<void> {
  if (runnerInterval) {
    clearInterval(runnerInterval);
    runnerInterval = null;
  }
  await runnerFlight;
}

/* ─── Helpers ─────────────────────────────────────────────────────────────── */

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
