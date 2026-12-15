import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { privateMailbox, selectedMailbox } from '../mailbox';
import { router } from '../trpc';
import { createRateLimiter } from '../../lib/rate-limit';
import { connect, change, listChannels, manage, preferences } from '../../mail/notifications/channels';
import { destination } from '../../mail/notifications/delivery';

const tests = createRateLimiter({ windowMs: 60_000, max: 6 });
function limitTests(owner: string) {
  if (!tests.hit(owner).ok)
    throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Try again in a minute.' });
}

export const notificationsRouter = router({
  list: privateMailbox.query(({ ctx }) => listChannels(ctx.session)),
  connect: selectedMailbox.input(z.object({ preferences, destination })).mutation(({ ctx, input }) => {
    limitTests(input.mailboxId);
    return connect(ctx.session, { preferences: input.preferences, destination: input.destination });
  }),
  manage: selectedMailbox.input(z.object({ id: z.uuid(), change })).mutation(({ ctx, input }) => {
    if (input.change.action === 'test') limitTests(input.mailboxId);
    return manage(ctx.session, input.id, input.change);
  }),
});
