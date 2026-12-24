/**
 * Per-user hotkey overrides on top of `defaultShortcuts`.
 *
 * The client renders the merged list; we just persist diffs against
 * the defaults.
 */

import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { defaultShortcuts, type ShortcutEntry } from '../lib/shortcuts';

import type { MailboxCredentials } from './identity';

export async function listShortcuts(mailbox: MailboxCredentials) {
  const rows = await db
    .select()
    .from(schema.userHotkeys)
    .where(eq(schema.userHotkeys.email, mailbox.email));
  const overrides = new Map<string, ShortcutEntry>();
  for (const r of rows) overrides.set(r.shortcutId, r.payload);
  return defaultShortcuts.map((s) => overrides.get(s.id) ?? s);
}

export const setShortcutInput = z.object({
  id: z.string(),
  keys: z.array(z.string()).nullable(),
});

export async function setShortcut(
  mailbox: MailboxCredentials,
  input: z.infer<typeof setShortcutInput>,
) {
  const base = defaultShortcuts.find((s) => s.id === input.id);
  if (!base) return { ok: false };
  const payload: ShortcutEntry = {
    ...base,
    override: input.keys,
  };
  const now = new Date();
  const existing = await db.query.userHotkeys.findFirst({
    where: and(
      eq(schema.userHotkeys.email, mailbox.email),
      eq(schema.userHotkeys.shortcutId, input.id),
    ),
  });
  if (existing) {
    await db
      .update(schema.userHotkeys)
      .set({ payload, updatedAt: now })
      .where(
        and(
          eq(schema.userHotkeys.email, mailbox.email),
          eq(schema.userHotkeys.shortcutId, input.id),
        ),
      );
  } else {
    await db.insert(schema.userHotkeys).values({
      email: mailbox.email,
      shortcutId: input.id,
      payload,
      updatedAt: now,
    });
  }
  return { ok: true };
}

export async function resetShortcuts(mailbox: MailboxCredentials) {
  await db.delete(schema.userHotkeys).where(eq(schema.userHotkeys.email, mailbox.email));
  return { ok: true };
}
