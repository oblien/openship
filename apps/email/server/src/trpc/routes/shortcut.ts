import { router, protectedProcedure } from '../trpc';
import { listShortcuts, setShortcutInput, setShortcut, resetShortcuts } from '../../mail/shortcut';

export const shortcutRouter = router({
  list: protectedProcedure.query(({ ctx }) => listShortcuts(ctx.session)),

  save: protectedProcedure
    .input(setShortcutInput)
    .mutation(({ ctx, input }) => setShortcut(ctx.session, input)),

  reset: protectedProcedure.mutation(({ ctx }) => resetShortcuts(ctx.session)),
});
