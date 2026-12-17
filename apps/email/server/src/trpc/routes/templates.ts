import { router, protectedProcedure } from '../trpc';
import {
  listTemplates,
  createTemplateInput,
  createTemplate,
  deleteTemplateInput,
  deleteTemplate,
} from '../../mail/templates';

export const templatesRouter = router({
  list: protectedProcedure.query(({ ctx }) => listTemplates(ctx.session)),

  create: protectedProcedure
    .input(createTemplateInput)
    .mutation(({ ctx, input }) => createTemplate(ctx.session, input)),

  delete: protectedProcedure
    .input(deleteTemplateInput)
    .mutation(({ ctx, input }) => deleteTemplate(ctx.session, input)),
});
