import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, schema } from "../../db";
import { decryptSecret } from "../../lib/crypto";
import { renderNewsletter } from "../../lib/newsletter-content";
import {
  deliverMailboxMessage,
  RecipientRejected,
  SendRejected,
  SendingThrottled,
} from "../../lib/outbound";
import { unsubscribeUrl } from "../../routes/newsletter-unsubscribe";
import { mailboxAuth, mailboxId, type MailboxCredentials } from "../identity";
import { campaignContent, contactEmail } from "./service";

const {
  newsletterList: lists,
  newsletterCampaign: campaigns,
  newsletterMember: members,
  newsletterContact: contacts,
  newsletterDelivery: deliveries,
} = schema;
const active = () => inArray(campaigns.state, ["scheduled", "sending"]);
const retryWindow = 15 * 60_000;
const handoffLease = 120_000;
const sendInterval = 2_500;
const throttleInterval = 60_000;

// One message per claim. Slow or throttled senders leave other mailboxes free to progress.
function claim(now: number) {
  return db.transaction(
    (tx) => {
      const row = tx
        .select({ campaign: campaigns, list: lists })
        .from(campaigns)
        .innerJoin(lists, eq(lists.id, campaigns.listId))
        .where(
          and(
            active(),
            lte(campaigns.nextAt, now),
            // Reserve at most one of the shared worker slots per mailbox.
            sql`not exists (
            select 1 from newsletter_campaign busy
            join newsletter_list audience on audience.id = busy.list_id
            where audience.owner = ${lists.owner} and busy.lease is not null and busy.next_at > ${now}
          )`,
          ),
        )
        .orderBy(asc(campaigns.nextAt))
        .limit(1)
        .get();
      if (!row) return;
      const { campaign, list } = row;
      const id = campaign.id;
      const pending = and(eq(deliveries.campaignId, id), eq(deliveries.state, "pending"));
      const next = tx
        .select({ member: members, contact: contacts, delivery: deliveries })
        .from(deliveries)
        .innerJoin(members, eq(deliveries.memberId, members.id))
        .innerJoin(contacts, eq(contacts.id, members.contactId))
        .where(and(pending, eq(members.listId, list.id), eq(contacts.owner, list.owner)))
        .limit(1)
        .get();
      if (!next) {
        tx.update(campaigns)
          .set({
            state: "completed",
            credentials: null,
            issue: null,
            finishedAt: now,
            nextAt: null,
            lease: null,
            revision: campaign.revision + 1,
          })
          .where(eq(campaigns.id, id))
          .run();
        return;
      }
      const target = and(eq(deliveries.campaignId, id), eq(deliveries.memberId, next.member.id));
      // Inspect the next indexed row only. Rescanning every remaining subscriber
      // for every submission makes large campaigns quadratic.
      const expired =
        next.delivery.updatedAt !== null && now - next.delivery.updatedAt > retryWindow;
      if (next.member.leftAt !== null || expired) {
        // Never replay an uncertain submission after the retry window.
        tx.update(deliveries)
          .set({
            state: next.delivery.attempts ? "unconfirmed" : "skipped",
            updatedAt: now,
          })
          .where(target)
          .run();
        tx.update(campaigns).set({ lease: null, nextAt: now }).where(eq(campaigns.id, id)).run();
        return;
      }
      const lease = randomUUID();
      tx.update(campaigns)
        .set({ state: "sending", lease, nextAt: now + handoffLease })
        .where(eq(campaigns.id, id))
        .run();
      tx.update(deliveries)
        .set({ attempts: next.delivery.attempts + 1, updatedAt: next.delivery.updatedAt ?? now })
        .where(target)
        .run();
      return { ...row, ...next, target, lease };
    },
    { behavior: "immediate" },
  );
}

export async function runNewsletterPass(now = Date.now()) {
  const job = claim(now);
  if (!job) return;
  const { campaign, list, member, delivery, lease, target } = job;
  const id = campaign.id;
  const claimed = and(eq(campaigns.id, id), eq(campaigns.lease, lease));
  const subscribed = () =>
    !!db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.id, member.id), eq(members.listId, list.id), isNull(members.leftAt)))
      .get();
  let state: typeof delivery.state = "pending";
  let receipt: string | null = null;
  let issue: string | null = null;
  let delay = sendInterval;
  let refused = false;
  try {
    if (!campaign.credentials || !campaign.origin)
      throw new SendRejected("Resume to confirm your sending credentials.");
    const mailbox: MailboxCredentials = JSON.parse(
      decryptSecret(campaign.credentials, "newsletter/auth/" + id),
    );
    if (mailboxId(mailbox) !== list.owner)
      throw new SendRejected("The campaign mailbox has changed.");
    const auth = mailboxAuth(mailbox);
    const domain = mailbox.email.split("@")[1].toLowerCase();
    const url = unsubscribeUrl(campaign.origin, member.id, id);
    const content = campaignContent(campaign);
    if (!content.from) throw new SendRejected("This newsletter has no confirmed sender.");
    const result = await deliverMailboxMessage(
      auth.smtp,
      auth.imap,
      {
        from: content.from,
        to: [contactEmail(job.contact)],
        subject: content.subject,
        ...renderNewsletter(content, list.name, url),
        messageId: `<newsletter-${id}-${member.id}@${domain}>`,
      },
      {
        campaignId: id,
        listId: "list-" + list.id + "." + domain,
        unsubscribeUrl: url,
        stillSubscribed: () =>
          subscribed() &&
          !!db.select({ id: campaigns.id }).from(campaigns).where(and(claimed, active())).get(),
      },
    );
    if (!("receipt" in result) || !result.receipt) throw new Error("Missing submission receipt");
    state = "submitted";
    receipt = result.receipt;
  } catch (error) {
    refused = error instanceof SendRejected && !delivery.attempts;
    if (!subscribed()) state = refused ? "skipped" : "unconfirmed";
    else if (error instanceof RecipientRejected) state = "rejected";
    else if (error instanceof SendingThrottled) {
      delay = throttleInterval;
    } else if (error instanceof SendRejected) issue = error.message;
    else if (delivery.attempts >= 2)
      issue = "Submission could not be confirmed. Check the connection before resuming.";
    else delay = 15_000 * (delivery.attempts + 1);
  }
  db.transaction((tx) => {
    const current = tx.select({ state: campaigns.state }).from(campaigns).where(claimed).get();
    if (!current) return;
    // Pace other campaigns on this mailbox too, leaving capacity for ordinary mail.
    const nextSlot = now + (delay === throttleInterval ? delay : sendInterval);
    tx.update(campaigns)
      .set({ nextAt: nextSlot })
      .where(
        and(
          active(),
          isNull(campaigns.lease),
          lte(campaigns.nextAt, nextSlot),
          inArray(
            campaigns.listId,
            tx.select({ id: lists.id }).from(lists).where(eq(lists.owner, list.owner)),
          ),
        ),
      )
      .run();
    const stopped = current.state === "paused" || current.state === "cancelled";
    if (current.state === "cancelled" && state === "pending" && !refused) state = "unconfirmed";
    // An explicit refusal has no uncertain handoff. Retrying a lost acknowledgement must reuse the original key.
    tx.update(deliveries)
      .set({
        state,
        receipt,
        ...(state !== "pending" && { updatedAt: now }),
        ...(refused && state === "pending" && { attempts: 0, updatedAt: null }),
      })
      .where(target)
      .run();
    tx.update(campaigns)
      .set({
        lease: null,
        nextAt: stopped || issue ? null : now + delay,
        ...(issue &&
          !stopped && {
            state: "paused" as const,
            credentials: null,
            issue,
            revision: campaign.revision + 1,
          }),
      })
      .where(claimed)
      .run();
  });
}

export function startNewsletterWorker() {
  // Bound simultaneous IMAP connections across mailboxes. The database lease
  // keeps a single campaign serial even when a handoff takes several seconds.
  let running = 0;
  const timer = setInterval(async () => {
    if (running >= 4) return;
    running++;
    try {
      await runNewsletterPass();
    } catch {
      console.error("[mail] Newsletter processing failed. Will check again.");
    } finally {
      running--;
    }
  }, 1000);
  timer.unref();
  return () => clearInterval(timer);
}
