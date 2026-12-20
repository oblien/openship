import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure } from "./trpc";
import { mailboxId } from "../mail/identity";

export const privateMailbox = protectedProcedure.use(({ ctx, next }) => {
  ctx.hono?.header("Cache-Control", "private, no-store");
  return next();
});
// The id is a stale-tab check. Only the session determines which mailbox to access.
export const selectedMailbox = privateMailbox
  .input(z.object({ mailboxId: z.string().length(64) }))
  .use(({ ctx, input, next }) => {
    if (input.mailboxId !== mailboxId(ctx.session))
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your mailbox changed. Reload the page and try again.",
      });
    return next();
  });
