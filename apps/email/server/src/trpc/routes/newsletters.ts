import { router } from "../trpc";
import { privateMailbox, selectedMailbox } from "../mailbox";
import { mailboxId } from "../../mail/identity";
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
  overviewInput,
  removeInput,
  removeMember,
  saveDraft,
  saveInput,
  subscribers,
} from "../../mail/newsletters/service";

export const newslettersRouter = router({
  overview: privateMailbox.input(overviewInput).query(({ ctx, input }) => ({
    mailboxId: mailboxId(ctx.session),
    ...overview(ctx.session, input),
    ...deliverySetup(ctx.session, ctx.hono ? mailIssuer(ctx.hono) : undefined),
  })),
  createList: selectedMailbox
    .input(listInput)
    .mutation(({ ctx, input }) => createList(ctx.session, input)),
  subscribers: selectedMailbox
    .input(membersInput)
    .query(({ ctx, input }) => subscribers(ctx.session, input)),
  addMembers: selectedMailbox
    .input(importInput)
    .mutation(({ ctx, input }) => addMembers(ctx.session, input)),
  remove: selectedMailbox
    .input(removeInput)
    .mutation(({ ctx, input }) => removeMember(ctx.session, input)),
  campaign: selectedMailbox
    .input(campaignInput)
    .query(({ ctx, input }) => campaignDetails(ctx.session, input)),
  save: selectedMailbox
    .input(saveInput)
    .mutation(({ ctx, input }) => saveDraft(ctx.session, input)),
  change: selectedMailbox
    .input(changeInput)
    .mutation(({ ctx, input }) => changeCampaign(ctx.session, input, ctx.hono ? mailIssuer(ctx.hono) : undefined)),
});
