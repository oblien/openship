import { router, protectedProcedure } from '../trpc';
import { userSettingsPatch } from '../../lib/schemas';
import { getSettings, updateSettings } from '../../mail/settings';

export const settingsRouter = router({
  get: protectedProcedure.query(({ ctx }) => getSettings(ctx.session)),

  save: protectedProcedure
    .input(userSettingsPatch)
    .mutation(({ ctx, input }) => updateSettings(ctx.session, input)),
});
