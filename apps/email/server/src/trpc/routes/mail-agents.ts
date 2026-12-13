import { z } from "zod";
import { router, protectedProcedure } from "../trpc";
import { TRPCError } from "@trpc/server";
import { createRateLimiter } from "../../lib/rate-limit";
import {
  agentName,
  agentScopes,
  grantDays,
  createGrant,
  listGrants,
  manageAgent,
} from "../../mail/grants";
import { mailboxId } from "../../mail/identity";
import { mailIssuer } from "../../mail/agent-origin";
import { decideAgent, reviewAgent } from "../../mail/agent-oauth";
import {
  approveJob,
  cancelJob,
  listJobs,
  rescheduleJob,
  jobDetails,
  jobStatus,
  removeJob,
} from "../../mail/outbox";

const item = z.object({ id: z.string().min(1).max(100), revision: z.number().int().positive() });

const issuance = createRateLimiter({ windowMs: 60_000, max: 10 });
const agent = protectedProcedure.use(({ ctx, next }) => {
  ctx.hono?.header("Cache-Control", "private, no-store");
  return next();
});
const selected = agent
  .input(z.object({ mailboxId: z.string().length(64) }))
  .use(({ ctx, input, next }) => {
    if (input.mailboxId !== mailboxId(ctx.session))
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your mailbox changed. Reopen agent settings.",
      });
    return next();
  });
const query = z.string().min(1).max(12000);
export const mailAgentsRouter = router({
  list: agent.query(({ ctx }) => ({
    mailboxId: mailboxId(ctx.session),
    email: ctx.session.email,
    issuer: ctx.hono ? (mailIssuer(ctx.hono) ?? null) : null,
    connections: listGrants(ctx.session),
  })),
  create: selected
    .input(z.object({ name: agentName, scopes: agentScopes, expiresInDays: grantDays }))
    .mutation(({ ctx, input }) => {
      if (!issuance.hit(mailboxId(ctx.session)).ok)
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Try again in a minute." });
      const { name, scopes, expiresInDays } = input;
      const { token, id } = createGrant(ctx.session, { name, scopes, expiresInDays });
      return { token, id };
    }),
  review: agent.input(z.object({ query })).query(({ ctx, input }) => {
    if (!ctx.hono) throw new TRPCError({ code: "BAD_REQUEST" });
    return {
      ...reviewAgent(ctx.hono, input.query),
      mailboxId: mailboxId(ctx.session),
      email: ctx.session.email,
    };
  }),
  authorize: selected
    .input(z.object({ query, scopes: agentScopes.nullable(), expiresInDays: grantDays }))
    .mutation(({ ctx, input }) => {
      if (!ctx.hono) throw new TRPCError({ code: "BAD_REQUEST" });
      return decideAgent(ctx.hono, ctx.session, input);
    }),
  restrict: selected
    .input(z.object({ id: z.uuid(), scopes: agentScopes }))
    .mutation(({ ctx, input }) => manageAgent(ctx.session, input.id, input.scopes)),
  revoke: selected
    .input(z.object({ id: z.uuid() }))
    .mutation(({ ctx, input }) => manageAgent(ctx.session, input.id)),
});

export const outboxRouter = router({
  status: protectedProcedure
    .input(z.object({ id: z.string().min(1).max(100) }))
    .query(({ ctx, input }) => jobStatus(ctx.session, input.id)),
  get: protectedProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) => jobDetails(ctx.session, input.id)),
  remove: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) => removeJob(ctx.session, input.id)),
  list: protectedProcedure
    .input(
      z.object({
        offset: z.number().int().min(0).max(100_000).default(0),
        view: z.enum(["upcoming", "history"]).optional(),
      }),
    )
    .query(({ ctx, input }) => listJobs(ctx.session, input.offset, input.view)),
  cancel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) => cancelJob(ctx.session, input.id)),
  approve: protectedProcedure
    .input(item)
    .mutation(({ ctx, input }) => approveJob(ctx.session, input.id, input.revision)),
  reschedule: protectedProcedure
    .input(item.extend({ at: z.iso.datetime({ offset: true }).optional() }))
    .mutation(({ ctx, input }) => rescheduleJob(ctx.session, input.id, input.revision, input.at)),
});
