import { router, protectedProcedure } from "../trpc";
import { mailIssuer } from "../../mail/agent-origin";
import {
  addMembers,
  campaignDetails,
  campaignInput,
  changeCampaign,
  changeInput,
  createList,
  deliverySetup,
  importInput,
  listInput,
  membersInput,
  overview,
  page,
  removeInput,
  removeMember,
  saveDraft,
  saveInput,
  subscribers,
} from "../../mail/newsletters/service";

export const newslettersRouter = router({
  overview: protectedProcedure.input(page).query(({ ctx, input }) => ({
    ...overview(ctx.session, input),
    ...deliverySetup(ctx.session, ctx.hono ? mailIssuer(ctx.hono) : undefined),
  })),
  createList: protectedProcedure
    .input(listInput)
    .mutation(({ ctx, input }) => createList(ctx.session, input)),
  subscribers: protectedProcedure
    .input(membersInput)
    .query(({ ctx, input }) => subscribers(ctx.session, input)),
  addMembers: protectedProcedure
    .input(importInput)
    .mutation(({ ctx, input }) => addMembers(ctx.session, input)),
  remove: protectedProcedure
    .input(removeInput)
    .mutation(({ ctx, input }) => removeMember(ctx.session, input)),
  campaign: protectedProcedure
    .input(campaignInput)
    .query(({ ctx, input }) => campaignDetails(ctx.session, input)),
  save: protectedProcedure
    .input(saveInput)
    .mutation(({ ctx, input }) => saveDraft(ctx.session, input)),
  change: protectedProcedure
    .input(changeInput)
    .mutation(({ ctx, input }) =>
      changeCampaign(ctx.session, input, ctx.hono ? mailIssuer(ctx.hono) : undefined),
    ),
});
