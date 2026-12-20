import { SQLiteError } from "bun:sqlite";
import { TRPCError } from "@trpc/server";
import { and, count, eq, exists, gt, inArray, lte, max, min, sql, type SQL } from "drizzle-orm";
import { db, schema, type DB } from "../../db";
import { env } from "../../env";
import { mailboxSendsPerMinute } from "../../lib/outbound";

const {
  newsletterCampaign: campaigns,
  newsletterList: lists,
  newsletterDelivery: deliveries,
  newsletterPacing: pacing,
} = schema;

// Take the write lock before reading membership, capacity or a worker lease.
// With a deferred transaction a competing writer can invalidate that snapshot.
type Writer = Pick<DB, "select" | "insert" | "update" | "delete" | "run">;
export function newsletterWrite<T>(write: (tx: Writer) => T): T {
  try {
    return db.transaction(write, { behavior: "immediate" });
  } catch (error) {
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY")
      throw new TRPCError({
        code: "CONFLICT",
        message: "The newsletter queue is busy. Try again in a moment.",
      });
    throw error;
  }
}

// Keep a fifth of the managed mailbox rate available for regular mail.
const perMinute = Math.floor(mailboxSendsPerMinute * 0.8);
export const sendInterval = Math.ceil(60_000 / perMinute);
export const activeCampaign = () => inArray(campaigns.state, ["scheduled", "sending"]);

// Existing Webmail schedules keep their original credential context. An agent
// schedule cannot be reinterpreted as an owner-approved send by clearing its grant.
export function campaignAuthContext(id: string, grantId: string | null) {
  return "newsletter/auth/" + id + (grantId ? "/" + grantId : "");
}

export const lostNewsletterAccess =
  "Newsletter access expired or was revoked. Review before resuming.";

// Run inside the permission change. Leave a claimed handoff its lease so the
// worker can still record a submission that has already reached the provider.
export function pauseAgentNewsletters(
  tx: Pick<DB, "select" | "update">,
  owner: string,
  ids: string[],
) {
  tx.update(campaigns)
    .set({
      state: "paused",
      credentials: null,
      grantId: null,
      issue: lostNewsletterAccess,
      revision: sql`${campaigns.revision} + 1`,
      nextAt: sql`case when ${campaigns.lease} is not null then ${campaigns.nextAt} end`,
    })
    .where(
      and(
        activeCampaign(),
        inArray(campaigns.grantId, ids),
        inArray(
          campaigns.listId,
          tx.select({ id: lists.id }).from(lists).where(eq(lists.owner, owner)),
        ),
      ),
    )
    .run();
}

// A delayed retry stays in the queue. Future schedules join only at their send time.
export const inQueue = (now: number) => and(activeCampaign(), lte(campaigns.scheduledAt, now));

function volume(reader: Pick<DB, "select">, filter: SQL | undefined) {
  // Count indexed pending ranges across all pages without materializing audiences.
  return reader
    .select({
      campaigns: count(),
      oldest: min(campaigns.scheduledAt),
      remaining: sql<number>`coalesce(sum((
        select count(*) from newsletter_delivery
        where campaign_id = ${campaigns.id} and state = 'pending'
      )), 0)`,
    })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(filter)
    .get()!;
}

// Called under the same immediate transaction as the audience snapshot. Pausing
// keeps the reservation. Resuming never reserves a second copy of the audience.
export function checkQueueCapacity(
  tx: Pick<DB, "select">,
  owner: string,
  workspace: string | null,
  recipients: number,
) {
  const held = volume(
    tx,
    and(
      workspace ? eq(campaigns.workspace, workspace) : eq(lists.owner, owner),
      inArray(campaigns.state, ["scheduled", "sending", "paused"]),
    ),
  );
  if (held.campaigns >= env.NEWSLETTER_MAX_CAMPAIGNS)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Campaign limit reached. Finish or cancel a campaign before scheduling another.",
    });
  if (recipients > env.NEWSLETTER_MAX_PENDING - held.remaining)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This audience exceeds the available queue capacity. Choose a smaller group or wait for other campaigns to finish.",
    });
}

// The predicate matches the partial index. Skips, retries, and later opt-outs
// never increase the measured rate.
export const recentSubmission = (now: number) =>
  and(
    sql`${deliveries.state} = 'submitted'`,
    gt(deliveries.updatedAt, now - 60_000),
    lte(deliveries.updatedAt, now),
  );

function submittedLastMinute(owner: string, now: number) {
  // Start with the last minute of handoffs. A normal join lets SQLite start
  // with every historical delivery for this owner on each refresh.
  const owned = db
    .select({ id: campaigns.id })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(and(eq(campaigns.id, deliveries.campaignId), eq(lists.owner, owner)));
  return db
    .select({ n: count() })
    .from(deliveries)
    .where(and(recentSubmission(now), exists(owned)))
    .get()!.n;
}

export function retryTime(owner: string, now: number, workspace: string | null) {
  const { retryAt } = db
    .select({ retryAt: max(pacing.nextAt) })
    .from(pacing)
    .where(
      and(
        inArray(pacing.owner, workspace ? [owner, workspace] : [owner]),
        eq(pacing.throttled, true),
        gt(pacing.nextAt, now),
      ),
    )
    .get()!;
  return retryAt;
}

export function queueStatus(owner: string, now: number, workspace: string | null) {
  const { oldest, ...summary } = volume(db, and(eq(lists.owner, owner), inQueue(now)));
  return {
    ...summary,
    perMinute,
    mailboxPerMinute: mailboxSendsPerMinute,
    retryAt: retryTime(owner, now, workspace),
    submittedLastMinute: submittedLastMinute(owner, now),
    fullMinute: oldest !== null && oldest <= now - 60_000,
  };
}
