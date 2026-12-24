/**
 * Zod schemas + shared types for user preferences.
 *
 * `defaultUserSettings` is the source of truth for what a fresh
 * `user_settings.settings` blob looks like. The client re-uses this
 * via `@zero/server/schemas` so both sides agree on the shape.
 */

import { z } from 'zod';
import { sanitizeSignatureHtml } from './signature';

// Custom IMAP keywords only. System flags and folder moves have separate permissions.
export const mailLabel = z.string()
  .regex(/^[\p{L}\p{N}_-]{1,64}$/u)
  .refine((value) => !/^(INBOX|SPAM)$/i.test(value));

// Webmail ships separately from the Cloud API. This estimate is for display only.
// Cloud recomputes the charge using the authenticated submission's decoded bytes.
export function managedAttachmentUsage(sizes: number[]) {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const MiB = 1024 * 1024;
  const error = sizes.length > 10
    ? 'You can attach up to 10 files.'
    : sizes.some(size => size <= 0 || size > 2 * MiB) || total > 5 * MiB
      ? 'Attach nonempty files up to 2 MiB each and 5 MiB combined.'
      : undefined;
  return { error, extra: Math.ceil(total * 10 / MiB) };
}

export const senderDisplayNameSchema = z.string().max(128)
    .regex(/^[^\p{Cc}\u2028\u2029<>]*$/u, 'Use a name without line breaks or angle brackets.')
    .trim();

export const userSettingsSchema = z.object({
  language: z.string().default('en'),
  timezone: z.string().default('UTC'),
  dynamicContent: z.boolean().default(false),
  externalImages: z.boolean().default(true),
  trustedSenders: z.array(z.string()).default([]),
  isOnboarded: z.boolean().default(false),
  colorTheme: z.enum(['light', 'dark', 'system']).default('system'),
  inboxType: z.enum(['default', 'important-first', 'unread-first']).default('default'),
  signature: z.string().max(100_000).transform(sanitizeSignatureHtml).default(''),
  signatureEnabled: z.boolean().default(false),
  zeroSignature: z.boolean().default(true),
  undoSendTime: z.number().int().min(0).max(30).default(5),
  customPrompt: z.string().default(''),
  autoRead: z.boolean().default(false),
  noteFolderId: z.string().nullable().default(null),
  defaultEmailAlias: z.string().default(''),
  senderDisplayName: senderDisplayNameSchema.default(''),
  undoSendEnabled: z.boolean().default(true),
  animations: z.boolean().default(true),
  imageCompression: z.boolean().default(true),
});

export type UserSettings = z.infer<typeof userSettingsSchema>;

// Zod applies field defaults even inside partial(). A patch must contain
// exactly the supplied preferences so one tab cannot reset another tab.
const preferenceFields = userSettingsSchema.shape;
const patchFields = Object.fromEntries(Object.entries(preferenceFields).map(
  ([key, field]) => [key, field.removeDefault()],
)) as { [K in keyof typeof preferenceFields]: ReturnType<typeof preferenceFields[K]['removeDefault']> };
export const userSettingsPatch = z.object(patchFields).partial();

export const defaultUserSettings: UserSettings = userSettingsSchema.parse({});

/**
 * Sign-in input - STRICT. Only the credentials.
 *
 * We deliberately do NOT accept imapHost / imapPort / smtpHost /
 * smtpPort from the client. Each Zero deployment serves exactly one
 * mail backend (the box it's installed alongside), so allowing the
 * browser to override the host turns sign-in into a credential
 * exfiltration channel - an attacker can post a phishing link that
 * sends the victim's password to an attacker-controlled IMAP server.
 * Hosts come from server env (DEFAULT_IMAP_HOST/DEFAULT_SMTP_HOST)
 * and from `defaultMailHosts(email)` only.
 */
export const signInSchema = z
  .object({
    email: z.email(),
    password: z.string().min(1),
    name: z.string().optional(),
  })
  .strict();

export type SignInInput = z.infer<typeof signInSchema>;
