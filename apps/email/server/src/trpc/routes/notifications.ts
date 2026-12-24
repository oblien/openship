import { z } from 'zod';
import { privateMailbox, selectedMailbox } from '../mailbox';
import { router } from '../trpc';
import {
  connect,
  directSetup,
  limitTests,
  listChannels,
  manage,
  manageInput,
} from '../../mail/notifications/channels';
import {
  beginHubSpot,
  finishHubSpot,
  hubspotSetup,
  hubspotStatus,
} from '../../mail/notifications/hubspot-oauth';

export const notificationsRouter = router({
  list: privateMailbox.query(({ ctx }) => ({
    ...listChannels(ctx.session),
    ...hubspotStatus(ctx.hono, ctx.session),
  })),
  beginHubSpot: selectedMailbox.input(hubspotSetup).mutation(({ ctx, input }) => {
    limitTests(input.mailboxId);
    return beginHubSpot(ctx.hono, ctx.session, { preferences: input.preferences, options: input.options });
  }),
  finishHubSpot: selectedMailbox
    .input(z.object({ id: z.uuid(), enable: z.boolean() }))
    .mutation(({ ctx, input }) => finishHubSpot(ctx.hono, ctx.session, input.id, input.enable)),
  connect: selectedMailbox.input(directSetup).mutation(({ ctx, input }) => {
    limitTests(input.mailboxId);
    return connect(ctx.session, { preferences: input.preferences, destination: input.destination });
  }),
  manage: selectedMailbox
    .input(manageInput)
    .mutation(({ ctx, input }) => manage(ctx.session, input.id, input.change)),
});
