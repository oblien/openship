import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema, type DB } from "../../db";
import { decryptSecret, encryptSecret, newsletterDigest } from "../../lib/crypto";
import type { NewsletterContent } from "../../lib/newsletter-content";
import { mailboxCredentials, mailboxId, type MailboxCredentials } from "../identity";
import { mailboxFromAddress, mailboxSender } from "../messages";
import { scheduledTime } from "../outbox";
import { isPinnedImapHost, usesOpenShipRelay } from "../sending-settings";

const {
  newsletterList: lists,
  newsletterCampaign: campaigns,
  newsletterMember: members,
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
export const page = z.object({ offset: z.number().int().min(0).max(1_000_000).default(0) });
export const listInput = z.object({ name: line(72) });
const address = z.string().trim().toLowerCase().max(254).pipe(z.email());
const memberIdFor = (listId: string, email: string) =>
  newsletterDigest("address", listId + "/" + email);
export const membersInput = page.extend({
  listId: id,
  email: address.optional(),
  status: z.enum(["all", "active", "unsubscribed"]).default("all"),
});
export const importInput = z.object({
  listId: id,
  consent: z.literal(true),
  emails: z.array(address).min(1).max(1000),
});
export const removeInput = z.object({ listId: id, memberId: z.string().regex(/^[a-f0-9]{64}$/) });
export const campaignInput = page.extend({ id });
const version = z.object({ id, revision: z.number().int().positive() });
export const saveInput = z.object({
  existing: version.optional(),
  listId: id,
  subject: line(160),
  body: z.string().trim().min(1).max(25_000),
  button: z
    .object({
      label: line(60),
      url: z
        .string()
        .max(1500)
        .regex(/^https:\/\//i)
        .refine((value) => {
          const url = URL.parse(value);
          return !!url && !url.username && !url.password && !/[\s\\]/.test(value);
        }, "Use an HTTPS link without credentials."),
    })
    .optional(),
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
export function memberEmail(row: Pick<typeof members.$inferSelect, "id" | "address">) {
  return decryptSecret(row.address, "newsletter/address/" + row.id);
}
export function deliverySetup(mailbox: MailboxCredentials, origin?: string) {
  const sender = mailboxSender(mailbox);
  const issue =
    !isPinnedImapHost(mailbox.imapHost, mailbox.imapPort) || !usesOpenShipRelay(mailbox.email)
      ? "Enable mailbox sending for this domain in OpenShip → Emails → Sending to send newsletters."
      : !origin || !origin.startsWith("https://") || new URL(origin).port
        ? "Configure the public HTTPS webmail address for unsubscribe links."
        : null;
  return { sender, issue };
}

export function createList(mailbox: MailboxCredentials, { name }: z.output<typeof listInput>) {
  const owner = mailboxId(mailbox);
  return db.transaction((tx) => {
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
  return db.transaction((tx) => {
    ownedList(tx, owner, listId);
    const joinedAt = Date.now();
    let added = 0;
    for (const email of new Set(emails)) {
      // A reimport cannot create a second membership or undo a previous unsubscribe.
      const id = memberIdFor(listId, email);
      if (
        tx
          .insert(members)
          .values({
            id,
            listId,
            joinedAt,
            address: encryptSecret(email, "newsletter/address/" + id),
          })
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
  db.update(members)
    .set({ leftAt: Date.now() })
    .where(and(eq(members.id, memberId), eq(members.listId, listId), isNull(members.leftAt)))
    .run();
}

const perPage = 25;
export function subscribers(
  mailbox: MailboxCredentials,
  { listId, status, offset, email }: z.output<typeof membersInput>,
) {
  ownedList(db, mailboxId(mailbox), listId);
  const rows = db
    .select()
    .from(members)
    .where(
      and(
        eq(members.listId, listId),
        email ? eq(members.id, memberIdFor(listId, email)) : undefined,
        status === "active"
          ? isNull(members.leftAt)
          : status === "unsubscribed"
            ? isNotNull(members.leftAt)
            : undefined,
      ),
    )
    .orderBy(desc(members.joinedAt), members.id)
    .limit(perPage + 1)
    .offset(offset)
    .all();
  return {
    more: rows.length > perPage,
    items: rows.slice(0, perPage).map((row) => ({
      id: row.id,
      email: memberEmail(row),
      joinedAt: row.joinedAt,
      leftAt: row.leftAt,
    })),
  };
}

const totals = {
  total: count(),
  submitted: sql<number>`count(*) filter (where ${deliveries.state} = 'submitted')`,
  rejected: sql<number>`count(*) filter (where ${deliveries.state} = 'rejected')`,
  unconfirmed: sql<number>`count(*) filter (where ${deliveries.state} = 'unconfirmed')`,
  skipped: sql<number>`count(*) filter (where ${deliveries.state} = 'skipped')`,
};
function summary(row: Campaign, name: string) {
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
    finishedAt,
    subject: campaignContent(row).subject,
  };
}

export function overview(mailbox: MailboxCredentials, { offset }: z.output<typeof page>) {
  const owner = mailboxId(mailbox);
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
    .where(eq(lists.owner, owner))
    .orderBy(desc(campaigns.createdAt), campaigns.id)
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
  const stats = db
    .select({
      total: count(),
      scheduled: sql<number>`count(*) filter (where ${campaigns.state} = 'scheduled')`,
      active: sql<number>`count(*) filter (where ${campaigns.state} = 'sending')`,
    })
    .from(campaigns)
    .innerJoin(lists, eq(lists.id, campaigns.listId))
    .where(eq(lists.owner, owner))
    .get()!;
  return {
    stats,
    lists: audiences,
    more: rows.length > perPage,
    campaigns: rows.slice(0, perPage).map(({ campaign, name }) => ({
      ...summary(campaign, name),
      total: 0,
      submitted: 0,
      rejected: 0,
      skipped: 0,
      unconfirmed: 0,
      ...counts.find((c) => c.id === campaign.id),
    })),
  };
}

export function campaignDetails(
  mailbox: MailboxCredentials,
  { id, offset }: z.output<typeof campaignInput>,
) {
  const { campaign, name } = ownedCampaign(db, mailboxId(mailbox), id);
  const rows = db
    .select({
      member: members,
      state: deliveries.state,
      receipt: deliveries.receipt,
      at: deliveries.updatedAt,
    })
    .from(deliveries)
    .innerJoin(members, eq(deliveries.memberId, members.id))
    .where(and(eq(deliveries.campaignId, id), eq(members.listId, campaign.listId)))
    .orderBy(deliveries.memberId)
    .limit(perPage + 1)
    .offset(offset)
    .all();
  return {
    ...summary(campaign, name),
    ...campaignContent(campaign),
    ...db.select(totals).from(deliveries).where(eq(deliveries.campaignId, id)).get()!,
    more: rows.length > perPage,
    recipients: rows.slice(0, perPage).map(({ member, ...item }) => ({
      ...item,
      email: memberEmail(member),
      leftAt: member.leftAt,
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

export function saveDraft(
  mailbox: MailboxCredentials,
  { existing, listId, ...content }: z.output<typeof saveInput>,
) {
  const owner = mailboxId(mailbox);
  return db.transaction((tx) => {
    ownedList(tx, owner, listId);
    const id = existing?.id ?? randomUUID();
    const values = {
      listId,
      content: encryptSecret(JSON.stringify(content), "newsletter/content/" + id),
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
) {
  const { id, revision, action } = input;
  const owner = mailboxId(mailbox);
  return db.transaction((tx) => {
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
        issue: null,
        finishedAt: cancel ? Date.now() : null,
        nextAt: campaign.lease ? campaign.nextAt : null,
      });
      return;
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
    if (action === "send") {
      // Freeze the audience at confirmation. Later imports must never join an already approved send.
      tx.run(sql`insert into newsletter_delivery (campaign_id, member_id)
        select ${id}, id from newsletter_member where list_id = ${campaign.listId} and left_at is null`);
      const total = tx
        .select({ n: count() })
        .from(deliveries)
        .where(eq(deliveries.campaignId, id))
        .get()!.n;
      // Members can only join once and leave once. Checking both counts catches
      // one person joining while another leaves, even if the total stays the same.
      const left = tx
        .select({ n: count(members.leftAt) })
        .from(members)
        .where(eq(members.listId, campaign.listId))
        .get()!.n;
      if (
        !total ||
        total !== input.expectedAudience?.active ||
        left !== input.expectedAudience.unsubscribed
      )
        throw invalid("The mailing list changed. Review the subscribers before sending.");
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
      scheduledAt,
      nextAt: scheduledAt,
      issue: null,
      origin,
      lease: null,
      content,
      credentials: encryptSecret(
        JSON.stringify(mailboxCredentials(mailbox)),
        "newsletter/auth/" + id,
      ),
    });
  });
}
