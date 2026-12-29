import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { db, schema, type DB } from "../../db";
import { decryptSecret } from "../../lib/crypto";
import { prepareInlineImages } from "../../lib/compose-content";
import { renderNewsletter } from "../../lib/newsletter-content";
import { decodeAttachments } from "../../lib/smtp";
import {
  deliverMailboxMessage,
  RecipientRejected,
  SendRejected,
  SendingThrottled,
} from "../../lib/outbound";
import { unsubscribeUrl } from "../../routes/newsletter-unsubscribe";
import { liveGrant } from "../grants";
import { mailboxAuth, mailboxId, type MailboxCredentials } from "../identity";
import { relayWorkspace } from "../sending-settings";
import { campaignContent, contactEmail } from "./service";
import {
  activeCampaign,
  campaignAuthContext,
  inQueue,
  lostNewsletterAccess,
  newsletterWrite,
  retryTime,
  sendInterval,
} from "./queue";

const {
  newsletterList: lists,
  newsletterCampaign: campaigns,
  newsletterMember: members,
  newsletterContact: contacts,
  newsletterDelivery: deliveries,
  newsletterPacing: pacing,
} = schema;
const retryWindow = 15 * 60_000;
const handoffLease = 120_000;

const pendingFor = (id: string) =>
  and(eq(deliveries.campaignId, id), eq(deliveries.state, "pending"));

function hasPending(tx: Pick<DB, "select">, id: string) {
  return !!tx
    .select({ id: deliveries.memberId })
    .from(deliveries)
    .where(pendingFor(id))
    .limit(1)
    .get();
}

const completed = (now: number) => ({
  state: "completed" as const,
  grantId: null,
  credentials: null,
  issue: null,
  finishedAt: now,
  nextAt: null,
  lease: null,
  revision: sql`${campaigns.revision} + 1`,
});

// One message per claim. Slow or throttled senders leave other mailboxes free to progress.
function claim(now: number) {
  return newsletterWrite((tx) => {
    const row = tx
      .select({ campaign: campaigns, list: lists })
      .from(campaigns)
      .innerJoin(lists, eq(lists.id, campaigns.listId))
      .leftJoin(pacing, eq(pacing.owner, lists.owner))
      .where(
        and(
          inQueue(now),
          lte(campaigns.nextAt, now),
          or(isNull(pacing.nextAt), lte(pacing.nextAt, now)),
          sql`not exists (
              select 1 from newsletter_pacing hold
              where hold.owner = ${campaigns.workspace} and hold.next_at > ${now}
            )`,
          // Reserve at most one of the shared worker slots per mailbox.
          sql`not exists (
            select 1 from newsletter_campaign busy
            join newsletter_list audience on audience.id = busy.list_id
            where audience.owner = ${lists.owner} and busy.lease is not null and busy.next_at > ${now}
          )`,
        ),
      )
      // Oldest available mailbox first. Within it only the campaign that
      // just took a turn moves to the back, even for identical schedules.
      .orderBy(
        asc(sql`max(coalesce(${pacing.nextAt}, 0), ${campaigns.nextAt})`),
        asc(campaigns.nextAt),
        asc(campaigns.createdAt),
        asc(campaigns.id),
      )
      .limit(1)
      .get();
    if (!row) return;
    const { campaign, list } = row;
    const id = campaign.id;
    const next = tx
      .select({ member: members, contact: contacts, delivery: deliveries })
      .from(deliveries)
      .innerJoin(members, eq(deliveries.memberId, members.id))
      .innerJoin(contacts, eq(contacts.id, members.contactId))
      .where(and(pendingFor(id), eq(members.listId, list.id), eq(contacts.owner, list.owner)))
      .limit(1)
      .get();
    if (!next) {
      tx.update(campaigns).set(completed(now)).where(eq(campaigns.id, id)).run();
      return;
    }
    const target = and(eq(deliveries.campaignId, id), eq(deliveries.memberId, next.member.id));
    // Inspect the next indexed row only. Rescanning every remaining subscriber
    // for every submission makes large campaigns quadratic.
    const expired = next.delivery.updatedAt !== null && now - next.delivery.updatedAt > retryWindow;
    if (next.member.leftAt !== null || expired) {
      // Never replay an uncertain submission after the retry window.
      tx.update(deliveries)
        .set({
          state: next.delivery.attempts ? "unconfirmed" : "skipped",
          updatedAt: now,
        })
        .where(target)
        .run();
      tx.update(campaigns)
        .set(hasPending(tx, id) ? { lease: null, nextAt: now } : completed(now))
        .where(eq(campaigns.id, id))
        .run();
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
  });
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
  let throttle: SendingThrottled | undefined;
  let refused = false;
  try {
    if (!campaign.credentials || !campaign.origin)
      throw new SendRejected("Resume to confirm your sending credentials.");
    const mailbox: MailboxCredentials = JSON.parse(
      decryptSecret(campaign.credentials, campaignAuthContext(id, campaign.grantId)),
    );
    const checkGrant = () => {
      if (campaign.grantId === null) return; // Confirmed in Webmail.
      const grant = liveGrant(campaign.grantId, list.owner, "mail:newsletter-send");
      if (!grant?.scopes.includes("mail:newsletters")) throw new SendRejected(lostNewsletterAccess);
    };
    checkGrant();
    if (mailboxId(mailbox) !== list.owner)
      throw new SendRejected("The campaign mailbox has changed.");
    const auth = mailboxAuth(mailbox);
    const domain = mailbox.email.split("@")[1].toLowerCase();
    const url = unsubscribeUrl(campaign.origin, member.id, id);
    const content = campaignContent(campaign);
    if (!content.from) throw new SendRejected("This newsletter has no confirmed sender.");
    const { text, html: rendered } = renderNewsletter(content, list.name, url);
    const { html, attachments } = prepareInlineImages(rendered);
    const result = await deliverMailboxMessage(
      auth.smtp,
      auth.imap,
      {
        from: content.from,
        to: [contactEmail(job.contact)],
        subject: content.subject,
        text,
        html,
        attachments: decodeAttachments(attachments),
        messageId: `<newsletter-${id}-${member.id}@${domain}>`,
      },
      {
        campaignId: id,
        workspace: campaign.workspace,
        listId: "list-" + list.id + "." + domain,
        unsubscribeUrl: url,
        beforeSubmit: () => {
          checkGrant();
          const active = db
            .select({ id: campaigns.id })
            .from(campaigns)
            .where(and(claimed, activeCampaign()))
            .get();
          if (!active || !subscribed()) throw new SendRejected("Newsletter delivery stopped.");
          if (relayWorkspace(mailbox.email) !== campaign.workspace)
            throw new SendRejected("The sending workspace changed. Create a new campaign.");
          // A sibling mailbox may have received a 429 during IMAP authentication.
          const at = Math.max(now, Date.now());
          const retryAt = retryTime(list.owner, at, campaign.workspace);
          if (retryAt) throw new SendingThrottled("Sending is rate limited.", retryAt - at);
        },
      },
    );
    if (!("receipt" in result) || !result.receipt) throw new Error("Missing submission receipt");
    state = "submitted";
    receipt = result.receipt;
  } catch (error) {
    refused = error instanceof SendRejected && !delivery.attempts;
    if (error instanceof SendingThrottled) throttle = error;
    if (!subscribed()) state = refused ? "skipped" : "unconfirmed";
    else if (error instanceof RecipientRejected) state = "rejected";
    else if (error instanceof SendRejected) issue = throttle ? null : error.message;
    else if (delivery.attempts >= 2)
      issue = "Submission could not be confirmed. Check the connection before resuming.";
    else delay = 15_000 * (delivery.attempts + 1);
  }
  newsletterWrite((tx) => {
    const current = tx.select({ state: campaigns.state }).from(campaigns).where(claimed).get();
    if (!current) return;
    // Persist one gate for this mailbox, including campaigns started or
    // resumed after a 429. A transient individual retry only delays its own job.
    const end = Math.max(now, Date.now());
    const gate = {
      nextAt: throttle ? end + Math.max(sendInterval, throttle.retryAfterMs) : now + sendInterval,
      throttled: !!throttle,
    };
    tx.insert(pacing)
      .values({ owner: list.owner, ...gate })
      .onConflictDoUpdate({ target: pacing.owner, set: gate })
      .run();
    if (throttle?.scope === "workspace" && campaign.workspace && throttle.retryAfterMs > 0) {
      // Two mailboxes can already be in flight. A late response must never
      // shorten the provider delay or turn a local mailbox limit into a tenant hold.
      const nextAt = end + throttle.retryAfterMs;
      tx.insert(pacing)
        .values({ owner: campaign.workspace, nextAt, throttled: true })
        .onConflictDoUpdate({
          target: pacing.owner,
          set: { nextAt: sql`max(${pacing.nextAt}, ${nextAt})`, throttled: true },
        })
        .run();
    }
    const stopped = current.state === "paused" || current.state === "cancelled";
    if (current.state === "cancelled" && state === "pending" && !refused) state = "unconfirmed";
    // An explicit refusal has no uncertain handoff. Retrying a lost acknowledgement must reuse the original key.
    tx.update(deliveries)
      .set({
        state,
        receipt,
        ...(state !== "pending" && { updatedAt: end }),
        ...(refused && state === "pending" && { attempts: 0, updatedAt: null }),
      })
      .where(target)
      .run();
    if (!stopped && state !== "pending" && !hasPending(tx, id)) {
      tx.update(campaigns).set(completed(end)).where(claimed).run();
      return;
    }
    tx.update(campaigns)
      .set({
        lease: null,
        nextAt: stopped || issue ? null : now + delay,
        ...(issue &&
          !stopped && {
            state: "paused" as const,
            grantId: null,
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
  }, 500);
  timer.unref();
  return () => clearInterval(timer);
}
