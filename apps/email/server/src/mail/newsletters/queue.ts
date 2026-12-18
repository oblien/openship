import { and, count, eq, inArray, lte, sql } from "drizzle-orm";
import { db, schema } from "../../db";
import { mailboxSendsPerMinute } from "../../lib/outbound";

const { newsletterCampaign: campaigns, newsletterList: lists, newsletterPacing: pacing } = schema;

// Keep a fifth of the managed mailbox rate available for regular mail.
const perMinute = Math.floor(mailboxSendsPerMinute * 0.8);
export const sendInterval = Math.ceil(60_000 / perMinute);
export const activeCampaign = () => inArray(campaigns.state, ["scheduled", "sending"]);

// A delayed retry stays in the queue. Future schedules join only at their send time.
export const inQueue = (now: number) => and(activeCampaign(), lte(campaigns.scheduledAt, now));

export function queueStatus(owner: string, now: number) {
  const gate = db.select().from(pacing).where(eq(pacing.owner, owner)).get();
  // Count the pending ranges in newsletter_pending, including campaigns off this page.
  const summary = db
    .select({
      campaigns: count(),
      remaining: sql<number>`coalesce(sum((
        select count(*) from newsletter_delivery
        where campaign_id = ${campaigns.id} and state = 'pending'
      )), 0)`,
    })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(and(eq(lists.owner, owner), inQueue(now)))
    .get()!;
  return {
    ...summary,
    perMinute,
    mailboxPerMinute: mailboxSendsPerMinute,
    retryAt: gate?.throttled && gate.nextAt > now ? gate.nextAt : null,
  };
}
