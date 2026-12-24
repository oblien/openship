import { maxMailLength, prepareInlineImages } from "../lib/compose-content";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import addresses from "email-addresses";
import { usesOpenShipRelay } from "./sending-settings";
import { managedAttachmentUsage, senderDisplayNameSchema } from "../lib/schemas";
import { eq } from "drizzle-orm";
import { db, schema } from "../db";
import { getThread, send as driverSend, normalizeFolderSlug } from "../lib/imap-driver";
import { mailboxAuth, type MailboxCredentials } from "./identity";
import { cleanDisplayName, defaultMailboxSenderName } from "./sender-name";

// Recipients arrive from the client as `{email, name}` objects (Sender).
// We accept either that or a bare email string for backward compat.
export const mailHeader = z
  .string()
  .max(998)
  .refine((value) => !/[\r\n\0]/.test(value), "Invalid mail header");
const header = mailHeader;
export const mailAttachment = z.object({
  name: z.string().max(255),
  contentId: z.string().regex(/^[\w.+@-]{1,78}$/).optional(),
  type: z.string().max(127),
  base64: z
    .string()
    .max(25 * 1024 * 1024)
    .refine((value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value) &&
      Buffer.from(value, "base64").toString("base64") === value, "Invalid Base64 attachment"),
});
const address = header.refine(
  (value) => addresses.parseOneAddress({ input: value, rfc6532: true })?.type === "mailbox",
  "Invalid email address",
);
const senderInput = z.union([address, z.object({ email: z.email(), name: header.optional() })]);
type SenderInput = z.infer<typeof senderInput>;
function senderToAddress(s: SenderInput): string {
  if (typeof s === "string") return s;
  return s.name ? `${JSON.stringify(s.name)} <${s.email}>` : s.email;
}

export function formatFromAddress(
  fromEmail: string | undefined,
  sessionEmail: string,
  sessionName: string | null | undefined,
): string {
  const raw = fromEmail || sessionEmail;
  if (raw.includes("<")) return raw;
  const name = cleanDisplayName(sessionName);
  return name ? `${JSON.stringify(name)} <${raw.trim()}>` : raw;
}

export function mailboxSender(mailbox: Pick<MailboxCredentials, "email" | "name">) {
  const email = mailbox.email.toLowerCase();
  const prefs = db.select({ settings: schema.userSettings.settings })
    .from(schema.userSettings).where(eq(schema.userSettings.email, email)).get();
  const name = prefs?.settings.senderDisplayName ?? defaultMailboxSenderName(mailbox);
  return { email, name, primary: true, managedSending: usesOpenShipRelay(email) };
}

export function mailboxFromAddress(mailbox: MailboxCredentials, from?: string | null, fromName?: string) {
  requireMailboxSender(from, mailbox.email);
  if (fromName !== undefined) return formatFromAddress(undefined, mailbox.email, fromName);
  const sender = mailboxSender(mailbox);
  return formatFromAddress(from ?? undefined, sender.email, sender.name);
}

/** Injectable seam for route-level tests; production uses the real IMAP/SMTP drivers. */
export const mailRouteInternals = {
  getThread,
  send: driverSend,
};

const maxAttachments = 100;
export const mailAttachments = z.array(mailAttachment).max(maxAttachments);
const folderInput = z.string().optional();
export const sendInput = z
  .object({
    to: z.array(senderInput).max(100),
    cc: z.array(senderInput).max(100).optional(),
    bcc: z.array(senderInput).max(100).optional(),
    subject: header,
    message: z.string().max(maxMailLength).optional(),
    text: z.string().max(maxMailLength).optional(),
    html: z.string().max(maxMailLength).optional(),
    body: z.string().max(maxMailLength).optional(),
    attachments: mailAttachments.optional(),
    fromEmail: address.optional(),
    fromName: senderDisplayNameSchema.optional(),
    draftId: z.string().optional(),
    threadId: z.string().nullable().optional(),
    isForward: z.boolean().optional(),
    originalMessage: z.string().optional(),
    originalMessageId: z.string().optional(),
    originalFolder: folderInput,
    scheduleAt: z.iso.datetime({ offset: true }).optional(),
    requestId: z.uuid().optional(),
    headers: z.record(header, header).optional(),
    inReplyTo: header.optional(),
    references: z.array(header).max(100).optional(),
  })
  .refine(
    (input) => input.to.length + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) > 0,
    "At least one recipient is required",
  );

export async function prepareMessage(
  mailbox: MailboxCredentials,
  input: z.infer<typeof sendInput>,
) {
  const fromAddress = mailboxFromAddress(mailbox, input.fromEmail, input.fromName);
  const refsHeader = input.headers?.References;
  const inReplyToHeader = input.headers?.["In-Reply-To"];

  let originalHtml = input.originalMessage;
  let forwardedAttachments: typeof input.attachments;
  if (input.isForward && input.originalMessageId) {
    const original = await mailRouteInternals.getThread(
      mailboxAuth(mailbox).imap,
      input.originalMessageId,
      normalizeFolderSlug(input.originalFolder),
      undefined,
      { includeAttachmentBytes: true, preserveContentIds: true },
    );
    if (!original?.latest) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Original message could not be loaded for forwarding",
      });
    }
    originalHtml = original.latest.decodedBody ?? originalHtml;
    forwardedAttachments = original.latest.attachments.map((attachment) => ({
      name: attachment.filename,
      type: attachment.contentType,
      base64: attachment.body,
      ...(attachment.contentId && { contentId: attachment.contentId }),
    }));
  }

  const files = [...(forwardedAttachments ?? []), ...(input.attachments ?? [])];
  const body = input.message ?? input.html ?? input.body;
  const inline = prepareInlineImages(body ?? "", files);
  if (inline.attachments.length) {
    const checked = mailAttachments.safeParse(inline.attachments);
    if (!checked.success || files.length + checked.data.length > maxAttachments)
      throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid or too many inline images." });
    files.push(...checked.data);
  }
  const outgoingHtml = input.isForward
    ? inline.html + (originalHtml ?? "")
    : originalHtml && (input.inReplyTo || inReplyToHeader)
      ? inline.html + "<blockquote>" + originalHtml + "</blockquote>"
      : body === undefined ? undefined : inline.html;
  const attachments = files.length ? files : undefined;

  if (attachments && usesOpenShipRelay(mailbox.email)) {
    const { error } = managedAttachmentUsage(attachments.map(file => Buffer.byteLength(file.base64, "base64")));
    if (error) throw new TRPCError({ code: "BAD_REQUEST", message: error });
  }

  return {
    from: fromAddress,
    message: {
      to: input.to.map(senderToAddress),
      cc: input.cc?.map(senderToAddress),
      bcc: input.bcc?.map(senderToAddress),
      subject: input.subject,
      html: outgoingHtml,
      text: input.text,
      attachments,
      inReplyTo: input.inReplyTo ?? inReplyToHeader ?? undefined,
      references:
        input.references ?? (refsHeader ? refsHeader.split(/\s+/).filter(Boolean) : undefined),
    },
  };
}

export function requireMailboxSender(from: string | null | undefined, mailbox: string) {
  const parsed = addresses.parseOneAddress({ input: from || mailbox, rfc6532: true });
  if (
    !parsed ||
    parsed.type !== "mailbox" ||
    parsed.address.toLowerCase() !== mailbox.toLowerCase()
  ) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Send from your signed-in mailbox." });
  }
}
