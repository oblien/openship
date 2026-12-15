/**
 * Saved compose templates - straightforward CRUD over `email_template`.
 */

import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { db, schema } from '../db';
import type { MailboxCredentials } from './identity';

export async function listTemplates(mailbox: MailboxCredentials) {
  const templates = await db
    .select()
    .from(schema.emailTemplate)
    .where(eq(schema.emailTemplate.email, mailbox.email));
  return { templates };
}

export const createTemplateInput = z.object({
  name: z.string().min(1),
  subject: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  to: z.array(z.string()).nullable().optional(),
  cc: z.array(z.string()).nullable().optional(),
  bcc: z.array(z.string()).nullable().optional(),
});

export async function createTemplate(
  mailbox: MailboxCredentials,
  input: z.infer<typeof createTemplateInput>,
) {
  const now = new Date();
  const id = nanoid(20);
  await db.insert(schema.emailTemplate).values({
    id,
    email: mailbox.email,
    name: input.name,
    subject: input.subject ?? null,
    body: input.body ?? null,
    to: input.to ?? null,
    cc: input.cc ?? null,
    bcc: input.bcc ?? null,
    createdAt: now,
    updatedAt: now,
  });
  return { id };
}

export const deleteTemplateInput = z.object({ id: z.string() });

export async function deleteTemplate(
  mailbox: MailboxCredentials,
  input: z.infer<typeof deleteTemplateInput>,
) {
  await db
    .delete(schema.emailTemplate)
    .where(
      and(eq(schema.emailTemplate.id, input.id), eq(schema.emailTemplate.email, mailbox.email)),
    );
  return { ok: true };
}
