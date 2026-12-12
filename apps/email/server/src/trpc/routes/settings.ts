/**
 * User settings - read/write the `user_settings` row keyed by email.
 *
 * Persist only specified preferences so an unrelated save keeps following
 * the mailbox default. An explicitly empty sender name means address only.
 */

import { eq } from 'drizzle-orm';
import { router, protectedProcedure } from '../trpc';
import { db, schema } from '../../db';
import { userSettingsPatch, defaultUserSettings, type UserSettings } from '../../lib/schemas';
import type { MailboxCredentials } from '../../mail/identity';
import { defaultMailboxSenderName } from '../../mail/sender-name';

function effectiveSettings(mailbox: Pick<MailboxCredentials, 'email' | 'name'>, saved?: Partial<UserSettings>): UserSettings {
  return { ...defaultUserSettings, senderDisplayName: defaultMailboxSenderName(mailbox), ...saved };
}

export const settingsRouter = router({
  get: protectedProcedure.query(async ({ ctx }) => {
    const row = await db.query.userSettings.findFirst({
      where: eq(schema.userSettings.email, ctx.session.email),
    });
    return { settings: effectiveSettings(ctx.session, row?.settings) };
  }),

  save: protectedProcedure
    .input(userSettingsPatch)
    .mutation(({ ctx, input }) => {
      const email = ctx.session.email;
      return db.transaction(tx => {
        const now = new Date();
        const current = tx.select().from(schema.userSettings).where(eq(schema.userSettings.email, email)).get();
        const settings = { ...current?.settings, ...input };
        tx.insert(schema.userSettings).values({ email, settings, createdAt: now, updatedAt: now })
          .onConflictDoUpdate({ target: schema.userSettings.email, set: { settings, updatedAt: now } }).run();
        return { settings: effectiveSettings(ctx.session, settings), success: true };
      }, { behavior: 'immediate' });
    }),
});
