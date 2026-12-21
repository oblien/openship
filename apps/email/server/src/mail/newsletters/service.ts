import { randomUUID } from "node:crypto";
import { load } from "cheerio";
import { TRPCError } from "@trpc/server";
import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  min,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { db, schema, type DB } from "../../db";
import { env } from "../../env";
import { createRateLimiter } from "../../lib/rate-limit";
import { decryptSecret, encryptSecret, newsletterDigest } from "../../lib/crypto";
import { escapeHtml } from "../../lib/escape-html";
import {
  attachImages,
  detachImages,
  newsletterButtonUrl,
  newsletterImageUsage,
  newsletterMarkup,
  type NewsletterContent,
} from "../../lib/newsletter-content";
import { mailboxCredentials, mailboxId, type MailboxCredentials } from "../identity";
import { mailboxFromAddress, mailboxSender } from "../messages";
import { scheduledTime } from "../outbox";
import { isPinnedImapHost, relayWorkspace } from "../sending-settings";
import {
  campaignAuthContext,
  checkQueueCapacity,
  inQueue,
  newsletterWrite,
  queueStatus,
  recentSubmission,
} from "./queue";

const {
  newsletterList: lists,
  newsletterCampaign: campaigns,
  newsletterMember: members,
  newsletterContact: contacts,
  newsletterDelivery: deliveries,
} = schema;
type Reader = Pick<DB, "select">;
type Campaign = typeof campaigns.$inferSelect;
const invalid = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\u2028\u2029]+$/u);
const id = z.uuid();
// Both Webmail and MCP perform synchronous imports and audience snapshots.
export const bulkWrites = createRateLimiter({ windowMs: 60_000, max: 10 });
function checkBulkWrite(owner: string) {
  if (!bulkWrites.hit(owner).ok)
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many bulk updates. Try again in a minute.",
    });
}

export const page = z.object({ offset: z.number().int().min(0).max(1_000_000).default(0) });
export const overviewInput = page.extend({ queueOnly: z.boolean().optional() });
export const listInput = z.object({ name: line(72) });
const address = z.string().trim().toLowerCase().max(254).pipe(z.email());
const contactIdFor = (owner: string, email: string) =>
  newsletterDigest("contact", owner + "/" + email);
export const membersInput = page.extend({
  listId: id.optional(),
  email: address.optional(),
  status: z.enum(["all", "active", "unsubscribed"]).default("all"),
});
export const importInput = z.object({
  listId: id,
  consent: z.literal(true),
  emails: z.array(address).min(1).max(1000),
});
export const removeInput = z.object({ listId: id, memberId: id });
export const campaignInput = page.extend({
  id,
  result: z.enum([...deliveries.state.enumValues, "unsubscribed"]).optional(),
});
const version = z.object({ id, revision: z.number().int().positive() });
export const saveInput = z.object({
  existing: version.optional(),
  listId: id,
  subject: line(160),
  body: z.union([
    z.string().trim().min(1).max(25_000),
    z.object({ html: z.string().max(1_500_000) }),
  ]),
  button: z
    .object({
      label: line(60),
      url: z
        .string()
        .max(1500)
        .refine(newsletterButtonUrl, "Use an HTTPS link without credentials."),
    })
    .optional(),
  hideHeading: z.boolean().optional(),
});
export const changeInput = version.extend({
  action: z.enum(["send", "pause", "resume", "cancel", "discard"]),
  scheduledAt: z.string().optional(),
  expectedAudience: z
    .object({ active: z.number().int().positive(), unsubscribed: z.number().int().nonnegative() })
    .optional(),
});

function ownedList(reader: Reader, owner: string, listId: string) {
  const list = reader
    .select()
    .from(lists)
    .where(and(eq(lists.owner, owner), eq(lists.id, listId)))
    .get();
  if (!list) throw new TRPCError({ code: "NOT_FOUND", message: "Mailing list not found." });
  return list;
}

function ownedCampaign(reader: Reader, owner: string, campaignId: string) {
  const row = reader
    .select({ campaign: campaigns, name: lists.name })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(and(eq(lists.owner, owner), eq(campaigns.id, campaignId)))
    .get();
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Campaign not found." });
  return row;
}

export function campaignContent(
  row: Pick<Campaign, "content" | "id">,
): NewsletterContent & { from?: string } {
  return JSON.parse(decryptSecret(row.content, "newsletter/content/" + row.id));
}
export function contactEmail(row: Pick<typeof contacts.$inferSelect, "id" | "address">) {
  return decryptSecret(row.address, "newsletter/address/" + row.id);
}
export function deliverySetup(mailbox: MailboxCredentials, origin?: string) {
  const sender = mailboxSender(mailbox);
  const issue =
    !isPinnedImapHost(mailbox.imapHost, mailbox.imapPort) || !sender.managedSending
      ? "Enable mailbox sending for this domain in OpenShip → Emails → Sending to send newsletters."
      : !origin || !origin.startsWith("https://") || new URL(origin).port
        ? "Configure the public HTTPS webmail address for unsubscribe links."
        : null;
  return { sender, issue };
}

export function createList(mailbox: MailboxCredentials, { name }: z.output<typeof listInput>) {
  const owner = mailboxId(mailbox);
  return newsletterWrite((tx) => {
    if (tx.select({ n: count() }).from(lists).where(eq(lists.owner, owner)).get()!.n >= 100)
      throw invalid("This mailbox has reached 100 lists.");
    const result = tx
      .insert(lists)
      .values({ id: randomUUID(), owner, name, createdAt: Date.now() })
      .onConflictDoNothing()
      .returning({ id: lists.id })
      .get();
    if (!result) throw invalid("This list name is already in use.");
    return result;
  });
}

export function addMembers(
  mailbox: MailboxCredentials,
  { emails, listId }: z.output<typeof importInput>,
) {
  const owner = mailboxId(mailbox);
  if (emails.length > 1) checkBulkWrite(owner);
  return newsletterWrite((tx) => {
    ownedList(tx, owner, listId);
    const joinedAt = Date.now();
    const used = tx.select({ n: count() }).from(contacts).where(eq(contacts.owner, owner)).get()!.n;
    let total = used;
    let added = 0;
    for (const email of new Set(emails)) {
      // A reimport cannot create a second membership or undo a previous unsubscribe.
      const contactId = contactIdFor(owner, email);
      const inserted = tx
        .insert(contacts)
        .values({
          id: contactId,
          owner,
          address: encryptSecret(email, "newsletter/address/" + contactId),
        })
        .onConflictDoNothing()
        .returning({ id: contacts.id })
        .get();
      if (inserted) {
        total++;
        if (total > env.NEWSLETTER_MAX_CONTACTS)
          throw invalid(
            "This import would exceed the mailbox subscriber limit. No contacts were added.",
          );
      }
      if (
        tx
          .insert(members)
          .values({ id: randomUUID(), contactId, listId, joinedAt })
          .onConflictDoNothing()
          .returning({ id: members.id })
          .get()
      )
        added++;
    }
    return { added, skipped: emails.length - added };
  });
}

export function removeMember(
  mailbox: MailboxCredentials,
  { listId, memberId }: z.output<typeof removeInput>,
) {
  ownedList(db, mailboxId(mailbox), listId);
  // A retry keeps the original opt-out time. A mismatched group must never report success.
  const match = db
    .update(members)
    .set({ leftAt: sql`coalesce(${members.leftAt}, ${Date.now()})` })
    .where(and(eq(members.id, memberId), eq(members.listId, listId)))
    .returning({ id: members.id })
    .get();
  if (!match) throw new TRPCError({ code: "NOT_FOUND", message: "Membership not found." });
}

const perPage = 25;
export function subscribers(
  mailbox: MailboxCredentials,
  { listId, status, offset, email }: z.output<typeof membersInput>,
) {
  const owner = mailboxId(mailbox);
  if (listId) ownedList(db, owner, listId);
  // Page distinct people first. Fetching memberships before pagination could
  // split a contact across pages or hide their opt-out from a different group.
  const active = sql<number>`count(*) filter (where ${members.leftAt} is null)`;
  const rows = db
    .select({ contact: contacts, joinedAt: min(members.joinedAt) })
    .from(contacts)
    .innerJoin(members, eq(members.contactId, contacts.id))
    .innerJoin(lists, eq(lists.id, members.listId))
    .where(
      and(
        eq(contacts.owner, owner),
        eq(lists.owner, owner),
        listId ? eq(lists.id, listId) : undefined,
        email ? eq(contacts.id, contactIdFor(owner, email)) : undefined,
      ),
    )
    .groupBy(contacts.id)
    .having(status === "all" ? undefined : status === "active" ? sql`${active} > 0` : eq(active, 0))
    .orderBy(desc(min(members.joinedAt)), contacts.id)
    .limit(perPage + 1)
    .offset(offset)
    .all();
  const slice = rows.slice(0, perPage);
  const memberships = db
    .select({
      id: members.id,
      contactId: members.contactId,
      listId: lists.id,
      name: lists.name,
      leftAt: members.leftAt,
    })
    .from(members)
    .innerJoin(lists, eq(lists.id, members.listId))
    .where(
      and(
        eq(lists.owner, owner),
        inArray(
          members.contactId,
          slice.map((r) => r.contact.id),
        ),
      ),
    )
    .orderBy(lists.name)
    .all();
  return {
    more: rows.length > perPage,
    items: slice.map(({ contact, joinedAt }) => ({
      email: contactEmail(contact),
      joinedAt: joinedAt!,
      memberships: memberships
        .filter((m) => m.contactId === contact.id)
        .map(({ id, listId, name, leftAt }) => ({ id, listId, name, leftAt })),
    })),
  };
}

const totals = {
  total: count(),
  unsubscribed: count(deliveries.unsubscribedAt),
  submitted: sql<number>`count(*) filter (where ${deliveries.state} = 'submitted')`,
  rejected: sql<number>`count(*) filter (where ${deliveries.state} = 'rejected')`,
  unconfirmed: sql<number>`count(*) filter (where ${deliveries.state} = 'unconfirmed')`,
  skipped: sql<number>`count(*) filter (where ${deliveries.state} = 'skipped')`,
};
function summary(row: Campaign, name: string, now: number) {
  const { id, listId, revision, state, issue, createdAt, scheduledAt, finishedAt } = row;
  return {
    id,
    listId,
    list: name,
    revision,
    state,
    issue,
    createdAt,
    scheduledAt,
    queued: state === "scheduled" && scheduledAt !== null && scheduledAt <= now,
    finishedAt,
    subject: campaignContent(row).subject,
  };
}

export function overview(
  mailbox: MailboxCredentials,
  { offset, queueOnly }: z.output<typeof overviewInput>,
) {
  const owner = mailboxId(mailbox);
  const now = Date.now();
  const directory = db
    .select({
      total: countDistinct(members.contactId),
      active: sql<number>`count(distinct ${members.contactId}) filter (where ${members.leftAt} is null)`,
    })
    .from(lists)
    .innerJoin(members, eq(lists.id, members.listId))
    .where(eq(lists.owner, owner))
    .get()!;
  const audiences = db
    .select({
      id: lists.id,
      name: lists.name,
      active: sql<number>`count(${members.id}) filter (where ${members.leftAt} is null)`,
      unsubscribed: count(members.leftAt),
    })
    .from(lists)
    .leftJoin(members, eq(lists.id, members.listId))
    .where(eq(lists.owner, owner))
    .groupBy(lists.id)
    .orderBy(desc(lists.createdAt), lists.id)
    .all();
  const rows = db
    .select({ campaign: campaigns, name: lists.name })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(and(eq(lists.owner, owner), queueOnly ? inQueue(now) : undefined))
    // Keep the rows stable across refreshes as each campaign takes its turn.
    .orderBy(queueOnly ? campaigns.scheduledAt : desc(campaigns.createdAt), campaigns.id)
    .limit(perPage + 1)
    .offset(offset)
    .all();
  const ids = rows.map((row) => row.campaign.id);
  const counts = db
    .select({ id: deliveries.campaignId, ...totals })
    .from(deliveries)
    .where(inArray(deliveries.campaignId, ids))
    .groupBy(deliveries.campaignId)
    .all();
  const future = sql`${campaigns.state} = 'scheduled' and ${campaigns.scheduledAt} > ${now}`;
  const stats = db
    .select({
      total: count(),
      nextScheduled: sql<number | null>`min(${campaigns.scheduledAt}) filter (where ${future})`,
      scheduled: sql<number>`count(*) filter (where ${future})`,
      active: sql<number>`count(*) filter (where ${campaigns.state} = 'sending')`,
    })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(eq(lists.owner, owner))
    .get()!;
  return {
    stats,
    queue: queueStatus(owner, now, relayWorkspace(mailbox.email)),
    directory: { active: directory.active, unsubscribed: directory.total - directory.active },
    lists: audiences,
    more: rows.length > perPage,
    campaigns: rows.slice(0, perPage).map(({ campaign, name }) => ({
      ...summary(campaign, name, now),
      total: 0,
      submitted: 0,
      rejected: 0,
      skipped: 0,
      unconfirmed: 0,
      unsubscribed: 0,
      ...counts.find((c) => c.id === campaign.id),
    })),
  };
}

/** Agents get image references instead of the encoded files. */
export function campaignSummary(
  mailbox: MailboxCredentials,
  input: z.output<typeof campaignInput>,
) {
  const details = campaignDetails(mailbox, input);
  return details.formatted
    ? { ...details, formatted: detachImages(details.formatted).html }
    : details;
}

export function campaignDetails(
  mailbox: MailboxCredentials,
  { id, offset, result }: z.output<typeof campaignInput>,
) {
  const owner = mailboxId(mailbox);
  const { campaign, name } = ownedCampaign(db, owner, id);
  const now = Date.now();
  const rows = db
    .select({
      contact: contacts,
      unsubscribedAt: deliveries.unsubscribedAt,
      state: deliveries.state,
      receipt: deliveries.receipt,
      at: deliveries.updatedAt,
    })
    .from(deliveries)
    .innerJoin(members, eq(deliveries.memberId, members.id))
    .innerJoin(contacts, eq(members.contactId, contacts.id))
    .where(
      and(
        eq(deliveries.campaignId, id),
        eq(members.listId, campaign.listId),
        eq(contacts.owner, owner),
        result === "unsubscribed"
          ? isNotNull(deliveries.unsubscribedAt)
          : result
            ? eq(deliveries.state, result)
            : undefined,
      ),
    )
    .orderBy(desc(deliveries.updatedAt), deliveries.memberId)
    .limit(perPage + 1)
    .offset(offset)
    .all();
  return {
    ...summary(campaign, name, now),
    queue: queueStatus(owner, now, relayWorkspace(mailbox.email)),
    fullMinute: campaign.scheduledAt !== null && campaign.scheduledAt <= now - 60_000,
    ...campaignContent(campaign),
    ...db
      .select({
        ...totals,
        submittedLastMinute: sql<number>`count(*) filter (where ${recentSubmission(now)})`,
      })
      .from(deliveries)
      .where(eq(deliveries.campaignId, id))
      .get()!,
    more: rows.length > perPage,
    recipients: rows.slice(0, perPage).map(({ contact, ...item }) => ({
      ...item,
      email: contactEmail(contact),
    })),
  };
}

function checkVersion(campaign: Campaign, revision: number) {
  if (campaign.revision !== revision)
    throw new TRPCError({
      code: "CONFLICT",
      message: "This campaign changed. Refresh before continuing.",
    });
}

// Derive both alternatives from one message so readers of text-only email
// get the same content as the HTML preview.
function messageBody(value: z.output<typeof saveInput>["body"], savedImages: () => string[]) {
  if (typeof value === "string") return { body: value };
  const reference = /\ssrc\s*=\s*["']?cid:/i;
  const html = reference.test(value.html) ? attachImages(value.html, savedImages()) : value.html;
  if (reference.test(html))
    throw invalid(
      "An image is missing from this draft. Upload it again or use an HTTPS image URL.",
    );
  const formatted = newsletterMarkup(html);
  const { html: markup, images } = detachImages(formatted);
  const { error } = newsletterImageUsage(images);
  if (error) throw invalid(error);
  const body = plainText(markup);
  if (!body) throw invalid("Write a message before saving.");
  if (body.length > 25_000 || markup.length > 80_000)
    throw invalid("Shorten your message to 25,000 characters or simplify the formatting.");
  return { body, formatted };
}

function plainText(html: string) {
  const document = load(html, null, false);
  document("*")
    .contents()
    .each((_, node) => {
      if (node.type === "text" && !document(node).closest("pre").length)
        node.data = node.data.replace(/[\t\n\r ]+/g, " ");
    });
  // Hidden preview lines belong in the inbox list, not the message.
  document("[style]")
    .filter((_, node) => /(?:^|;)display:none/i.test(document(node).attr("style")!))
    .remove();
  document("img").each((_, node) => {
    const image = document(node);
    // Keep the description apart from whatever follows the image.
    image.closest("a").after(" ");
    image.replaceWith(escapeHtml(image.attr("alt") ?? "") + (image.parent().length ? "" : "\n"));
  });
  document("a[href]").each((_, node) => {
    const href = document(node).attr("href")!;
    const label = document(node).text().trim();
    if (label && href.replace(/^(?:mailto|tel):/i, "") !== label)
      document(node).append(escapeHtml(" (" + href + ")"));
  });
  document("br").replaceWith("\n");
  document("td,th").append(" ");
  document("p,li,h1,h2,h3,h4,blockquote,pre,div,tr").append("\n");
  return document
    .root()
    .text()
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n (?! )/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function saveDraft(
  mailbox: MailboxCredentials,
  { existing, listId, subject, body, button, hideHeading }: z.output<typeof saveInput>,
) {
  const owner = mailboxId(mailbox);
  const savedImages = () =>
    existing
      ? detachImages(
          campaignContent(ownedCampaign(db, owner, existing.id).campaign).formatted ?? "",
        ).images
      : [];
  const message = messageBody(body, savedImages);
  const content = JSON.stringify({ subject, ...message, button, hideHeading });
  return newsletterWrite((tx) => {
    ownedList(tx, owner, listId);
    const id = existing?.id ?? randomUUID();
    const values = {
      listId,
      content: encryptSecret(content, "newsletter/content/" + id),
    };
    if (existing) {
      const { campaign } = ownedCampaign(tx, owner, id);
      checkVersion(campaign, existing.revision);
      if (campaign.state !== "draft") throw invalid("Only drafts can be edited.");
      tx.update(campaigns)
        .set({ ...values, revision: existing.revision + 1 })
        .where(eq(campaigns.id, id))
        .run();
    } else {
      tx.insert(campaigns)
        .values({ ...values, id, state: "draft", createdAt: Date.now() })
        .run();
    }
    return { id, revision: (existing?.revision ?? 0) + 1 };
  });
}

export function changeCampaign(
  mailbox: MailboxCredentials,
  input: z.output<typeof changeInput>,
  origin?: string,
  authorizeDelivery?: () => string,
) {
  const { id, revision, action } = input;
  const owner = mailboxId(mailbox);
  if (action === "send") checkBulkWrite(owner);
  return newsletterWrite((tx) => {
    // Serialize authorization with grant changes and the queue write.
    const grantId = authorizeDelivery?.() ?? null;
    const { campaign } = ownedCampaign(tx, owner, id);
    checkVersion(campaign, revision);
    const active = campaign.state === "sending" || campaign.state === "scheduled";
    const update = (values: Partial<Campaign>) =>
      tx
        .update(campaigns)
        .set({ ...values, revision: revision + 1 })
        .where(eq(campaigns.id, id))
        .run();
    if (action === "discard" && campaign.state === "draft") {
      tx.delete(campaigns).where(eq(campaigns.id, id)).run();
      return;
    }
    if (
      (action === "cancel" && (active || campaign.state === "paused")) ||
      (action === "pause" && active)
    ) {
      const cancel = action === "cancel";
      update({
        state: cancel ? "cancelled" : "paused",
        credentials: null,
        grantId: null,
        issue: null,
        finishedAt: cancel ? Date.now() : null,
        nextAt: campaign.lease ? campaign.nextAt : null,
      });
      return { id, revision: revision + 1, state: cancel ? "cancelled" : "paused" };
    }
    if (
      !(action === "send" && campaign.state === "draft") &&
      !(action === "resume" && campaign.state === "paused")
    )
      throw invalid("This action is unavailable for the current campaign.");
    const { issue } = deliverySetup(mailbox, origin);
    if (issue) throw invalid(issue);
    if (campaign.lease && (campaign.nextAt ?? 0) > Date.now())
      throw invalid("A handoff is in progress. Try again shortly.");
    if (campaign.origin && campaign.origin !== origin)
      throw invalid("Resume from the original webmail address.");
    const scheduledAt = scheduledTime(input.scheduledAt, 15_000);
    const workspace = relayWorkspace(mailbox.email);
    if (action === "resume" && workspace !== campaign.workspace)
      throw invalid("The sending workspace changed. Create a new campaign.");
    if (action === "send") {
      // The immediate write lock protects membership and capacity until commit.
      // Comparing both counts also catches an opt-out offset by a new subscriber.
      const { total, left } = tx
        .select({ total: count(), left: count(members.leftAt) })
        .from(members)
        .where(eq(members.listId, campaign.listId))
        .get()!;
      const activeCount = total - left;
      if (
        !activeCount ||
        activeCount !== input.expectedAudience?.active ||
        left !== input.expectedAudience.unsubscribed
      )
        throw invalid("The mailing list changed. Review the subscribers before sending.");
      checkQueueCapacity(tx, owner, workspace, activeCount);
      tx.run(sql`insert into newsletter_delivery (campaign_id, member_id)
        select ${id}, id from newsletter_member where list_id = ${campaign.listId} and left_at is null`);
    }
    // Keep the approved sender stable across retries, even after a display name change.
    const content =
      action === "send"
        ? encryptSecret(
            JSON.stringify({
              ...campaignContent(campaign),
              from: mailboxFromAddress(mailbox),
            }),
            "newsletter/content/" + id,
          )
        : campaign.content;
    update({
      state: "scheduled",
      workspace,
      scheduledAt,
      nextAt: scheduledAt,
      issue: null,
      origin,
      lease: null,
      content,
      grantId,
      credentials: encryptSecret(
        JSON.stringify(mailboxCredentials(mailbox)),
        campaignAuthContext(id, grantId),
      ),
    });
    return { id, revision: revision + 1, state: "scheduled", scheduledAt };
  });
}
