/**
 * User settings - read/write the `user_settings` row keyed by email.
 *
 * Persist only specified preferences so an unrelated save keeps following
 * the mailbox default. An explicitly empty sender name means address only.
 */

import { eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { defaultUserSettings, type UserSettings } from '../lib/schemas';
import type { MailboxCredentials } from './identity';
import { defaultMailboxSenderName } from './sender-name';

function effectiveSettings(
  mailbox: Pick<MailboxCredentials, 'email' | 'name'>,
  saved?: Partial<UserSettings>,
): UserSettings {
  return { ...defaultUserSettings, senderDisplayName: defaultMailboxSenderName(mailbox), ...saved };
}

export async function getSettings(mailbox: MailboxCredentials) {
  const row = await db.query.userSettings.findFirst({
    where: eq(schema.userSettings.email, mailbox.email),
  });
  return { settings: effectiveSettings(mailbox, row?.settings) };
}

export function updateSettings(mailbox: MailboxCredentials, input: Partial<UserSettings>) {
  const email = mailbox.email;
  return db.transaction(
    (tx) => {
      const now = new Date();
      const current = tx
        .select()
        .from(schema.userSettings)
        .where(eq(schema.userSettings.email, email))
        .get();
      const settings = { ...current?.settings, ...input };
      tx.insert(schema.userSettings)
        .values({ email, settings, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: schema.userSettings.email,
          set: { settings, updatedAt: now },
        })
        .run();
      return { settings: effectiveSettings(mailbox, settings), success: true };
    },
    { behavior: 'immediate' },
  );
}
