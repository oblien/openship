/**
 * Labels = IMAP keywords (a.k.a. user flags).
 *
 * Dovecot stores keywords per mailbox, but most clients expose a
 * flat namespace so we read keywords across folders and union them.
 * For now `list` returns whatever keywords appear in INBOX; create
 * is a no-op (keywords spring into existence the first time they're
 * applied via modifyLabels).
 */

import { z } from "zod";
import { listLabels } from "../../mail/labels";
import { router, protectedProcedure } from "../trpc";

const colorSchema = z.object({
  backgroundColor: z.string(),
  textColor: z.string(),
});

type LabelColor = z.infer<typeof colorSchema>;

export interface Label {
  id: string;
  name: string;
  color: LabelColor | undefined;
  type: string;
}

export const labelsRouter = router({
  list: protectedProcedure.query(({ ctx }): Promise<Label[]> => listLabels(ctx.imap)),

  create: protectedProcedure
    .input(z.object({ name: z.string().min(1), color: colorSchema.optional() }))
    .mutation(({ input }): Label => ({
      id: input.name,
      name: input.name,
      color: input.color ?? undefined,
      type: "user",
    })),

  update: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        color: colorSchema.optional(),
      }),
    )
    .mutation(({ input }): Label => ({
      id: input.id,
      name: input.name ?? input.id,
      color: input.color ?? undefined,
      type: "user",
    })),

  delete: protectedProcedure.input(z.object({ id: z.string() })).mutation(() => ({ ok: true })),
});
