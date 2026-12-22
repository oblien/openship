import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { buildContext } from "../src/ctx";
import { newslettersRouter } from "../src/trpc/routes/newsletters";
import { db, schema } from "../src/db";
import { env } from "../src/env";
import * as imap from "../src/lib/imap";
import * as smtp from "../src/lib/smtp";
import { deliverMailboxMessage, SendingThrottled } from "../src/lib/outbound";
import { mailboxAuth, mailboxId } from "../src/mail/identity";
import { createGrant, manageAgent, type MailScope } from "../src/mail/grants";
import { toolCaller } from "./fixtures/mail-mcp";
import { configureSending } from "../src/mail/sending-settings";
import {
  addMembers,
  bulkWrites,
  campaignDetails,
  changeCampaign,
  createList,
  importInput,
  overview,
  removeMember,
  membersInput,
  saveDraft,
  saveInput,
  subscribers,
} from "../src/mail/newsletters/service";
import { runNewsletterPass } from "../src/mail/newsletters/worker";
import { unsubscribeRoutes, unsubscribePrefix } from "../src/routes/newsletter-unsubscribe";

const mailbox = {
  email: "editor@paper.example",
  name: "The Paper",
  password: "not-a-real-password",
  imapHost: "news.mail.example",
  imapPort: 993,
  smtpHost: "news.mail.example",
  smtpPort: 465,
};
const other = { ...mailbox, email: "other@paper.example" };
const origin = "https://mail.paper.example";
const originalUrl = env.MAIL_PUBLIC_URL;
const previous = { host: env.DEFAULT_IMAP_HOST, port: env.DEFAULT_IMAP_PORT };
const setup = () => {
  const auth = spyOn(imap, "withImap").mockResolvedValue(undefined);
  const native = spyOn(smtp, "sendMail").mockRejectedValue(new Error("No SMTP"));
  const api = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ id: "receipt", state: "queued" }, { status: 202 }),
  );
  return { auth, native, api };
};
const limits = {
  NEWSLETTER_MAX_CONTACTS: env.NEWSLETTER_MAX_CONTACTS,
  NEWSLETTER_MAX_CAMPAIGNS: env.NEWSLETTER_MAX_CAMPAIGNS,
  NEWSLETTER_MAX_PENDING: env.NEWSLETTER_MAX_PENDING,
};
let mock: ReturnType<typeof setup>;
beforeEach(() => {
  env.MAIL_PUBLIC_URL = origin;
  env.DEFAULT_IMAP_HOST = mailbox.imapHost;
  env.DEFAULT_IMAP_PORT = mailbox.imapPort;
  configureSending("paper.example", "https://api.openship.io", "opsh_pat_example", "fixture");
  mock = setup();
});
afterEach(() => {
  bulkWrites.reset(mailboxId(mailbox));
  bulkWrites.reset(mailboxId(other));
  env.MAIL_PUBLIC_URL = originalUrl;
  setSystemTime();
  Object.assign(env, limits);
  for (const spy of Object.values(mock)) spy.mockRestore();
  env.DEFAULT_IMAP_HOST = previous.host;
  env.DEFAULT_IMAP_PORT = previous.port;
  for (const table of [
    schema.mailGrant,
    schema.newsletterDelivery,
    schema.newsletterPacing,
    schema.newsletterCampaign,
    schema.newsletterMember,
    schema.newsletterContact,
    schema.newsletterList,
  ])
    db.delete(table).run();
  db.delete(schema.sendingDomain).run();
});

function agent(scopes: MailScope[], owner = mailbox) {
  const { token, id } = createGrant(owner, {
    name: "Newsletter test",
    scopes: ["mail:newsletters", ...scopes],
    expiresInDays: 1,
  });
  return { id, call: toolCaller(token, origin) };
}

test("MCP separates audience, draft and delivery grants and queues a reviewed snapshot", async () => {
  const { call: audience } = agent(["mail:newsletter-subscribers"]);
  const { call: edit } = agent(["mail:newsletter-drafts"]);
  const { call: send } = agent(["mail:newsletter-send"]);
  const group = { name: "Community" };
  await expect(edit("mail_create_subscriber_group", group)).rejects.toThrow("not granted");
  const { id: listId } = await audience("mail_create_subscriber_group", group);
  const batch = { listId, emails: ["a@example.org", "A@example.org", "b@example.org"] };
  await expect(audience("mail_import_subscribers", batch)).rejects.toThrow("consent");
  const members = { ...batch, consent: true };
  expect(await audience("mail_import_subscribers", members)).toEqual({ added: 2, skipped: 1 });
  const foreign = agent(["mail:newsletter-subscribers"], other);
  await expect(foreign.call("mail_import_subscribers", members)).rejects.toThrow("not found");
  const draft = { listId, subject: "Community update", body: "Hello" };
  await expect(send("mail_save_newsletter_draft", draft)).rejects.toThrow("not granted");
  const first = await edit("mail_save_newsletter_draft", draft);
  const saved = await edit("mail_save_newsletter_draft", { ...draft, existing: first, body: "Hi" });
  const expectedAudience = { active: 2, unsubscribed: 0 };
  const reviewed = { ...saved, expectedAudience };
  await expect(edit("mail_send_newsletter", reviewed)).rejects.toThrow("not granted");
  await expect(send("mail_send_newsletter", { ...first, expectedAudience })).rejects.toThrow(
    "changed",
  );
  const scheduledAt = new Date(Date.now() + 60_000).toISOString();
  const scheduled = await send("mail_schedule_newsletter", { ...reviewed, scheduledAt });
  expect(scheduled.state).toBe("scheduled");
  expect(scheduled.scheduledAt).toBe(Date.parse(scheduledAt));
  await expect(send("mail_send_newsletter", reviewed)).rejects.toThrow("changed");
  const version = (revision: number) => ({ id: saved.id, revision });
  const paused = await send("mail_pause_newsletter", version(scheduled.revision));
  expect(paused.state).toBe("paused");
  await audience("mail_import_subscribers", { ...members, emails: ["later@example.org"] });
  const resumed = await send("mail_resume_newsletter", {
    ...version(paused.revision),
    scheduledAt,
  });
  expect(resumed.state).toBe("scheduled");
  const details = await send("mail_get_newsletter", { id: saved.id });
  expect(details.total).toBe(2);
  expect(details.body).toBe("Hi");
  await runNewsletterPass(Date.parse(scheduledAt) - 1);
  expect(mock.api).not.toHaveBeenCalled();
  await runNewsletterPass(Date.parse(scheduledAt));
  expect(mock.api).toHaveBeenCalledTimes(1);
  const stopped = await send("mail_cancel_newsletter", version(resumed.revision));
  expect(stopped.state).toBe("cancelled");
});

test("MCP draft removal requires the authoring scope, matching mailbox and latest unsent revision", async () => {
  const { saved, details, send } = draft();
  const { call } = agent(["mail:newsletter-drafts"]);
  const discard = "mail_discard_newsletter_draft";
  await expect(agent(["mail:newsletter-send"]).call(discard, saved)).rejects.toThrow("not granted");
  await expect(agent(["mail:newsletter-drafts"], other).call(discard, saved)).rejects.toThrow(
    "not found",
  );
  await expect(call(discard, { ...saved, revision: 2 })).rejects.toThrow("changed");
  const second = saveDraft(mailbox, { listId: details().listId, subject: "Discard", body: "Test" });
  await call(discard, second);
  expect(() => campaignDetails(mailbox, { id: second.id, offset: 0 })).toThrow(/not found/);
  send();
  await expect(call(discard, { ...saved, revision: 2 })).rejects.toThrow("unavailable");
  expect(details().state).toBe("scheduled");
});

test("MCP rejects a different group's membership and accepts a repeated opt-out", async () => {
  const { listId, members } = draft();
  const second = createList(mailbox, { name: "Early access" });
  addMembers(mailbox, { ...members, listId: second.id });
  const { call } = agent(["mail:newsletter-subscribers"]);
  const lookup = { listId, email: "ada@example.org" };
  const { items } = await call("mail_list_subscribers", lookup);
  const membershipId = (group: string) =>
    items[0].memberships.find((m: { listId: string }) => m.listId === group).id;
  const unsubscribe = (memberId: string) => call("mail_unsubscribe_member", { listId, memberId });
  await expect(unsubscribe(membershipId(second.id))).rejects.toThrow("Membership not found");
  const active = async (group: string) =>
    (await call("mail_list_subscribers", { ...lookup, listId: group, status: "active" })).items;
  expect(await active(listId)).toHaveLength(1);
  await unsubscribe(membershipId(listId));
  await unsubscribe(membershipId(listId));
  expect(await active(listId)).toHaveLength(0);
  expect(await active(second.id)).toHaveLength(1);
});

test("MCP checks opt-outs at send time and stops when delivery permission is withdrawn", async () => {
  const { saved, listId, details, members } = draft();
  const { id, call } = agent(["mail:newsletter-send", "mail:newsletter-subscribers"]);
  const { items } = await call("mail_list_subscribers", { listId });
  await call("mail_unsubscribe_member", { listId, memberId: items[0].memberships[0].id });
  expect((await call("mail_import_subscribers", members)).added).toBe(0);
  await expect(
    call("mail_send_newsletter", {
      ...saved,
      expectedAudience: { active: 2, unsubscribed: 0 },
    }),
  ).rejects.toThrow("changed");
  const reviewed = { ...saved, expectedAudience: { active: 1, unsubscribed: 1 } };
  await expect(call("mail_schedule_newsletter", reviewed)).rejects.toThrow("scheduledAt");
  await expect(call("mail_send_newsletter", { ...reviewed, scheduledAt: "bad" })).rejects.toThrow();
  const queued = await call("mail_send_newsletter", reviewed);
  expect(queued.state).toBe("scheduled");
  expect(details().total).toBe(1);
  manageAgent(mailbox, id, ["mail:newsletters"]);
  await runNewsletterPass(queued.scheduledAt);
  expect(mock.api).not.toHaveBeenCalled();
  expect(details().state).toBe("paused");
});

test("replacing a restricted token cannot restart its old campaign", async () => {
  const { saved, listId, details } = draft();
  const { id, call } = agent(["mail:newsletter-send"]);
  const scheduledAt = Date.now() + 60_000;
  const scheduled = await call("mail_schedule_newsletter", {
    ...saved,
    expectedAudience: { active: 2, unsubscribed: 0 },
    scheduledAt: new Date(scheduledAt).toISOString(),
  });
  const ownerSend = schedule(mailbox, listId, scheduledAt + 60_000, 2);
  manageAgent(mailbox, id, ["mail:newsletters"]);
  expect(details()).toMatchObject({ state: "paused", revision: scheduled.revision + 1 });
  expect(campaignDetails(mailbox, { id: ownerSend, offset: 0 }).state).toBe("scheduled");
  createGrant(mailbox, {
    replace: { id, previousScopes: ["mail:newsletters"] },
    scopes: ["mail:newsletters", "mail:newsletter-send"],
  });
  await runNewsletterPass(scheduledAt);
  expect(mock.api).not.toHaveBeenCalled();
  expect(details().state).toBe("paused");
  // Only an explicit resume authorizes the remaining recipients again.
  setSystemTime(scheduledAt);
  changeCampaign(mailbox, { id: saved.id, revision: details().revision, action: "resume" }, origin);
  manageAgent(mailbox, id);
  await runNewsletterPass(scheduledAt + 15_000);
  expect(mock.api).toHaveBeenCalledTimes(1);
});

test("revocation clears scheduled credentials immediately and leaves other grants alone", async () => {
  const { saved, details } = draft();
  const { id, call } = agent(["mail:newsletter-send"]);
  await call("mail_schedule_newsletter", {
    ...saved,
    expectedAudience: { active: 2, unsubscribed: 0 },
    scheduledAt: new Date(Date.now() + 60_000).toISOString(),
  });
  manageAgent(mailbox, agent(["mail:newsletter-send"]).id);
  expect(details().state).toBe("scheduled");
  manageAgent(mailbox, id);
  expect(db.select().from(schema.newsletterCampaign).get()).toMatchObject({
    state: "paused",
    grantId: null,
    credentials: null,
    nextAt: null,
    revision: 3,
  });
});

test("an expired connection cannot dispatch an unattended newsletter", async () => {
  const { saved, details } = draft();
  const { call } = agent(["mail:newsletter-send"]);
  const scheduledAt = Date.now() + 2 * 86_400_000;
  await call("mail_schedule_newsletter", {
    ...saved,
    expectedAudience: { active: 2, unsubscribed: 0 },
    scheduledAt: new Date(scheduledAt).toISOString(),
  });
  setSystemTime(scheduledAt);
  await runNewsletterPass();
  expect(mock.api).not.toHaveBeenCalled();
  expect(details()).toMatchObject({ state: "paused", submitted: 0 });
  expect(db.select().from(schema.newsletterCampaign).get()?.credentials).toBeNull();
});

test("losing newsletter access during IMAP verification stops the claimed handoff", async () => {
  const { saved, details } = draft();
  const { id, call } = agent(["mail:newsletter-send"]);
  const queued = await call("mail_send_newsletter", {
    ...saved,
    expectedAudience: { active: 2, unsubscribed: 0 },
  });
  let handoffIssue: unknown;
  mock.auth.mockImplementationOnce(async () => {
    manageAgent(mailbox, id);
    try {
      changeCampaign(
        mailbox,
        {
          id: saved.id,
          revision: details().revision,
          action: "resume",
        },
        origin,
      );
    } catch (error) {
      handoffIssue = error;
    }
  });
  await runNewsletterPass(queued.scheduledAt);
  expect(handoffIssue).toBeInstanceOf(Error);
  expect(String(handoffIssue)).toMatch(/handoff/);
  expect(mock.api).not.toHaveBeenCalled();
  expect(details()).toMatchObject({ state: "paused", submitted: 0, revision: 3 });
  expect(db.select().from(schema.newsletterCampaign).get()?.lease).toBeNull();
});

test("Webmail and MCP share bulk write capacity for the selected mailbox", async () => {
  const { members, saved, details } = draft();
  const { call } = agent(["mail:newsletter-send", "mail:newsletter-subscribers"]);
  for (let i = 0; i < 8; i++) addMembers(mailbox, members);
  await call("mail_import_subscribers", members);
  await expect(
    call("mail_send_newsletter", {
      ...saved,
      expectedAudience: { active: 2, unsubscribed: 0 },
    }),
  ).rejects.toThrow("Too many bulk updates");
  expect(details()).toMatchObject({ state: "draft", total: 0 });
  expect(audience(other, 2)).toBeTruthy();
});

function draft() {
  const { id: listId } = createList(mailbox, { name: "The Weekly" });
  const members = importInput.parse({
    listId,
    emails: ["Ada@example.org", "ada@example.org", "ben@example.org"],
    consent: true,
  });
  expect(addMembers(mailbox, members)).toEqual({ added: 2, skipped: 1 });
  const saved = saveDraft(mailbox, {
    listId,
    subject: "Hello",
    body: "News <script>bad()</script>",
  });
  const send = () =>
    changeCampaign(
      mailbox,
      { ...saved, action: "send", expectedAudience: { active: 2, unsubscribed: 0 } },
      origin,
    );
  const details = () => campaignDetails(mailbox, { id: saved.id, offset: 0 });
  return { listId, saved, members, send, details };
}

test("newsletter permissions and active opt-ins are scoped to an exact mailbox and list", () => {
  const { listId, saved, details } = draft();
  const exact = membersInput.parse({ listId, email: " ADA@example.org " });
  expect(subscribers(mailbox, exact).items.map((m) => m.email)).toEqual(["ada@example.org"]);
  expect(subscribers(mailbox, { ...exact, status: "unsubscribed" }).items).toHaveLength(0);
  expect(() => subscribers(other, exact)).toThrow();
  expect(overview(other, { offset: 0 }).lists).toEqual([]);
  expect(() => subscribers(other, { listId, offset: 0, status: "all" })).toThrow();
  expect(() => campaignDetails(other, { id: saved.id, offset: 0 })).toThrow();
  expect(() =>
    changeCampaign(
      other,
      { ...saved, action: "send", expectedAudience: { active: 2, unsubscribed: 0 } },
      origin,
    ),
  ).toThrow();
  expect(() =>
    changeCampaign(
      mailbox,
      { ...saved, action: "send", expectedAudience: { active: 1, unsubscribed: 0 } },
      origin,
    ),
  ).toThrow();
  expect(() =>
    changeCampaign(
      mailbox,
      { ...saved, action: "send", expectedAudience: { active: 2, unsubscribed: 0 } },
      "http://mail.example",
    ),
  ).toThrow();
  expect(details().total).toBe(0);
  expect(importInput.safeParse({ listId, emails: ["a@example.org"], consent: false }).success).toBe(
    false,
  );
  expect(
    saveInput.safeParse({
      listId,
      subject: "x",
      body: "hello",
      button: { label: "click", url: "javascript:alert(1)" },
    }).success,
  ).toBe(false);
  expect(details().state).toBe("draft");
  expect(mock.api).not.toHaveBeenCalled();
});

test("a swapped subscriber invalidates a review even if the count stays the same", () => {
  const { listId, send, details } = draft();
  const member = subscribers(mailbox, { listId, status: "active", offset: 0 }).items[0]!;
  removeMember(mailbox, { listId, memberId: member.memberships[0]!.id });
  addMembers(mailbox, { listId, emails: ["new@example.org"], consent: true });
  expect(send).toThrow("mailing list changed");
  expect(details()).toMatchObject({ state: "draft", total: 0 });
});

test("rich drafts keep composer formatting and derive a matching text message for scheduled sends", async () => {
  const { listId, saved, details } = draft();
  const subject = "Weekly news";
  const html =
    '<h2 onclick="bad()">Launch</h2><p style="color:red">Hello <strong>Ada</strong> &amp; Ben<br>Today.</p>' +
    '<svg><script>bad()</script></svg><img src="http://other.example/insecure">' +
    '<a href="https://other.example/link">Details</a>';
  const edited = saveDraft(
    mailbox,
    saveInput.parse({ existing: saved, listId, subject, body: { html } }),
  );
  const message = details();
  expect(message.body).toBe(
    "Launch\nHello Ada & Ben\nToday.\nDetails (https://other.example/link)",
  );
  expect(message.formatted).toBe(
    '<h2>Launch</h2><p style="color:red">Hello <strong>Ada</strong> &amp; Ben<br />Today.</p>' +
      '<a href="https://other.example/link">Details</a>',
  );
  changeCampaign(
    mailbox,
    {
      ...edited,
      action: "send",
      expectedAudience: { active: 2, unsubscribed: 0 },
    },
    origin,
  );
  const at = details().scheduledAt!;
  await runNewsletterPass(at - 1);
  expect(mock.api).not.toHaveBeenCalled();
  await runNewsletterPass(at);
  const sent = JSON.parse(String(mock.api.mock.calls[0][1]?.body));
  expect(sent.html).toContain(message.formatted);
  expect(sent.html).not.toContain("insecure");
  expect(sent.html).toContain(sent.unsubscribeUrl);
  expect(sent.text).toContain(message.body);
  expect(sent.text).toContain(sent.unsubscribeUrl);
  expect(mock.native).not.toHaveBeenCalled();
});

const png = (bytes: number) =>
  "data:image/png;base64," + Buffer.alloc(bytes, bytes % 251).toString("base64");

test("designed campaigns send layouts and inline images, and always keep the unsubscribe footer", async () => {
  const { listId, saved, details } = draft();
  const [banner, icon] = [png(3000), png(200)];
  const html =
    '<div style="display:none;max-height:0">Inbox preview</div>' +
    '<table role="presentation" width="100%" bgcolor="#f3f3f5" style="background:#f3f3f5;position:fixed;inset:0"><tr>' +
    `<td align="center" style="padding:34px 24px;margin-bottom:-90px"><img src="${banner}" width="600" alt="Thanks for using OpenShip" onerror="bad()"></td></tr>` +
    `<tr><td style="background:url(https://other.example/open.gif)"><p>Hi there,</p><a href="https://openship.io"><img src="${icon}" alt="Website"></a>` +
    `<a href="javascript:bad()"><img src="${icon}" alt="Again"></a><img src="data:image/svg+xml;base64,PHN2Zz4="></td></tr></table></div></body>`;
  const edited = saveDraft(
    mailbox,
    saveInput.parse({
      existing: saved,
      listId,
      subject: "Thanks",
      body: { html },
      hideHeading: true,
    }),
  );
  expect(details().body).toBe(
    "Thanks for using OpenShip\nHi there,\nWebsite (https://openship.io) Again",
  );
  changeCampaign(
    mailbox,
    { ...edited, action: "send", expectedAudience: { active: 2, unsubscribed: 0 } },
    origin,
  );
  await runNewsletterPass(details().scheduledAt!);
  const sent = JSON.parse(String(mock.api.mock.calls[0][1]?.body));
  expect(sent.html).toContain('<td align="center" style="padding:34px 24px">');
  expect(sent.html).toContain(
    '<img src="cid:image-1" width="600" alt="Thanks for using OpenShip" />',
  );
  expect(sent.html.match(/cid:image-2/g)).toHaveLength(2);
  expect(sent.html).not.toMatch(/data:|position|url\(|javascript|onerror|<h1/);
  expect(sent.html.indexOf(sent.unsubscribeUrl)).toBeGreaterThan(sent.html.indexOf("</table>"));
  expect(sent.attachments).toEqual(
    [banner, icon].map((image, i) => ({
      filename: `image-${i + 1}.png`,
      contentType: "image/png",
      content: image.split(",")[1],
      disposition: "inline",
      contentId: "image-" + (i + 1),
    })),
  );
});

test("agents edit a draft with image references instead of the encoded files", async () => {
  const { listId, saved, details } = draft();
  const { call } = agent(["mail:newsletter-drafts"]);
  const save = (existing: { id: string; revision: number }, html: string) =>
    call("mail_save_newsletter_draft", { existing, listId, subject: "News", body: { html } });
  const first = await save(saved, `<p>Hello</p><img src="${png(900)}" alt="Banner">`);
  const { formatted } = await call("mail_get_newsletter", { id: saved.id });
  expect(formatted).toBe('<p>Hello</p><img src="cid:image-1" alt="Banner" />');
  const second = await save(first, formatted.replace("Hello", "Hi"));
  expect(details().formatted).toBe(`<p>Hi</p><img src="${png(900)}" alt="Banner" />`);
  await expect(save(second, '<p>Hi</p><img src="cid:image-2">')).rejects.toThrow("missing");
  await expect(
    save(second, `<p>Hi</p><img src="${png(700_000)}"><img src="${png(700_001)}">`),
  ).rejects.toThrow();
  expect(() =>
    saveDraft(mailbox, {
      existing: second,
      listId,
      subject: "News",
      body: { html: `<p>Hi</p><img src="${png(550_000)}"><img src="${png(550_001)}">` },
    }),
  ).toThrow("1 MiB");
  const oversized = '<img src="cid:image-1">'.repeat(1_500);
  await expect(save(second, "<p>Hi</p>" + oversized)).rejects.toThrow("too large");
  expect(details().formatted).toBe(`<p>Hi</p><img src="${png(900)}" alt="Banner" />`);
});

test("rich drafts reject invisible and oversized content, and preserve literal plain text", () => {
  const { listId, saved, details } = draft();
  for (const html of [
    "<p><br></p>",
    '<img src="https://other.example/empty">',
    "<p>" + "x".repeat(25_001) + "</p>",
  ]) {
    expect(() =>
      saveDraft(mailbox, { existing: saved, listId, subject: "Empty", body: { html } }),
    ).toThrow();
  }
  expect(details().body).toBe("News <script>bad()</script>");
  expect(details().formatted).toBeUndefined();
});

test("disabling the relay after scheduling stops delivery even if SMTP is available", async () => {
  const { send, details } = draft();
  send();
  db.delete(schema.sendingDomain).run();
  await runNewsletterPass(details().scheduledAt!);
  expect(details()).toMatchObject({ state: "paused", submitted: 0 });
  expect(mock.api).not.toHaveBeenCalled();
  expect(mock.native).not.toHaveBeenCalled();
});

test("one personal message per opt-in, frozen recipients, safe GET and list-scoped idempotent POST", async () => {
  const { listId, saved, members, send, details } = draft();
  send();
  expect(() => send()).toThrow();
  addMembers(mailbox, { listId, emails: ["late@example.org"], consent: true });
  const otherList = createList(mailbox, { name: "Product" });
  addMembers(mailbox, { ...members, listId: otherList.id });
  const at = details().scheduledAt!;
  await runNewsletterPass(at - 1);
  expect(mock.api).not.toHaveBeenCalled();
  await runNewsletterPass(at);
  await runNewsletterPass(at + 3_000);
  await runNewsletterPass(at + 6_000);
  expect(mock.api).toHaveBeenCalledTimes(2);
  const messages = mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(messages.map((m) => m.to[0]).sort()).toEqual(["ada@example.org", "ben@example.org"]);
  for (const m of messages) {
    expect(m).toMatchObject({
      category: "marketing",
      metadata: { campaign: saved.id },
      from: mailbox.email,
    });
    expect(m.listId).toEndWith(".paper.example");
    expect(m.to).toHaveLength(1);
    expect(m.html).toContain(m.unsubscribeUrl);
    expect(m.html).toContain("<a ses:no-track ");
    expect(m.html).not.toContain("<script>");
    expect(m.unsubscribeUrl).not.toContain("@");
  }
  expect(messages[0].unsubscribeUrl).not.toBe(messages[1].unsubscribeUrl);
  expect(details()).toMatchObject({ state: "completed", submitted: 2, total: 2 });
  expect(db.select().from(schema.newsletterCampaign).get()?.credentials).toBeNull();
  const app = new Hono().route(unsubscribePrefix, unsubscribeRoutes);
  const url = messages[0].unsubscribeUrl;
  const body = new URLSearchParams({ "List-Unsubscribe": "One-Click" });
  const post = (target: string, data: BodyInit) =>
    app.request(target, { method: "POST", body: data });
  const landing = await app.request(url);
  expect(landing.status).toBe(200);
  const confirmation = await landing.text();
  expect(confirmation).toContain("The Weekly");
  expect(confirmation).not.toContain(messages[0].to[0]);
  expect(confirmation).toContain('method="post"');
  expect((await post(url + "0", body)).status).toBe(404);
  expect((await post(url, "wrong")).status).toBe(400);
  expect(overview(mailbox, { offset: 0 }).lists.find((l) => l.id === listId)?.active).toBe(3);
  expect((await post(url, body)).status).toBe(200);
  expect(await (await app.request(url)).text()).toContain("You’re unsubscribed");
  const form = new FormData();
  form.set("List-Unsubscribe", "One-Click");
  expect((await post(url, form)).status).toBe(200);
  expect(addMembers(mailbox, members).added).toBe(0);
  expect(
    subscribers(mailbox, { listId, status: "unsubscribed", offset: 0 }).items.map((m) => m.email),
  ).toEqual(messages[0].to);
  expect(
    subscribers(mailbox, { listId: otherList.id, status: "active", offset: 0 }).items,
  ).toHaveLength(2);
});

test("checks for opt-outs during mailbox authentication and supports pause, resume and cancel", async () => {
  const { saved, listId, details, send } = draft();
  send();
  const first = details();
  mock.auth.mockImplementationOnce(async () => {
    for (const member of subscribers(mailbox, { listId, status: "active", offset: 0 }).items)
      removeMember(mailbox, { listId, memberId: member.memberships[0]!.id });
  });
  await runNewsletterPass(first.scheduledAt!);
  expect(mock.api).not.toHaveBeenCalled();
  expect(details().skipped).toBe(1);
  const change = (action: "pause" | "resume" | "cancel") =>
    changeCampaign(mailbox, { id: saved.id, revision: details().revision, action }, origin);
  change("pause");
  expect(details().state).toBe("paused");
  change("resume");
  change("cancel");
  expect(details().state).toBe("cancelled");
  await runNewsletterPass(Date.now() + 500_000);
  expect(mock.api).not.toHaveBeenCalled();
});

test.each([
  ["mail_marketing_paused", "Check Emails → Sending"],
  ["mail_marketing_disabled", "Check your sending plan and verified domain"],
])("%s pauses the campaign for review without falling back to SMTP", async (code, guidance) => {
  const { send, details } = draft();
  send();
  mock.api.mockResolvedValueOnce(Response.json({ code }, { status: 403 }));
  const at = details().scheduledAt!;
  await runNewsletterPass(at);
  await runNewsletterPass(at + 30_000);
  expect(details()).toMatchObject({ state: "paused", submitted: 0 });
  expect(details().issue).toContain(guidance);
  expect(mock.api).toHaveBeenCalledTimes(1);
  expect(mock.native).not.toHaveBeenCalled();
});

test("an expired uncertain receipt never causes a replay or blocks remaining subscribers", async () => {
  const { send, details } = draft();
  send();
  mock.api.mockRejectedValueOnce(new Error("timeout"));
  const at = details().scheduledAt!;
  await runNewsletterPass(at);
  await runNewsletterPass(at + 16 * 60_000);
  expect(details().unconfirmed).toBe(1);
  await runNewsletterPass(at + 17 * 60_000);
  await runNewsletterPass(at + 18 * 60_000);
  expect(details()).toMatchObject({ state: "completed", submitted: 1, unconfirmed: 1 });
  const messages = mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(messages).toHaveLength(2);
  expect(messages[0].to[0]).not.toBe(messages[1].to[0]);
});

test("concurrent workers lock the handoff and recheck cancellation after authenticating", async () => {
  const { send, saved, details } = draft();
  send();
  const at = details().scheduledAt!;
  mock.auth.mockImplementationOnce(async () => {
    await runNewsletterPass(at + 1000);
    changeCampaign(
      mailbox,
      { id: saved.id, revision: details().revision, action: "cancel" },
      origin,
    );
  });
  await runNewsletterPass(at);
  expect(details()).toMatchObject({ state: "cancelled", submitted: 0 });
  expect(mock.auth).toHaveBeenCalledTimes(1);
  expect(mock.api).not.toHaveBeenCalled();
});

test("uses the same sender, payload and idempotency key after a lost receipt and a manual pause", async () => {
  const { send, details, saved } = draft();
  send();
  mock.api.mockRejectedValueOnce(new Error("timeout"));
  const at = details().scheduledAt!;
  await runNewsletterPass(at);
  changeCampaign(mailbox, { id: saved.id, revision: details().revision, action: "pause" }, origin);
  changeCampaign(
    { ...mailbox, name: "New name" },
    { id: saved.id, revision: details().revision, action: "resume" },
    origin,
  );
  await runNewsletterPass(at + 16_000);
  expect(mock.api).toHaveBeenCalledTimes(2);
  expect(mock.api.mock.calls[0][1]?.body).toEqual(mock.api.mock.calls[1][1]?.body);
  expect(details().submitted).toBe(1);
  expect(mock.native).not.toHaveBeenCalled();
});

test("one directory entry across groups, independent opt-outs and mailbox-private lookups", () => {
  const { listId, members } = draft();
  const second = createList(mailbox, { name: "Early access" });
  const foreign = createList(other, { name: "Early access" });
  addMembers(mailbox, { ...members, listId: second.id });
  addMembers(other, { ...members, listId: foreign.id });
  const exact = membersInput.parse({ email: "Ada@EXAMPLE.ORG" });
  const ada = subscribers(mailbox, exact).items[0]!;
  expect(ada.memberships).toHaveLength(2);
  expect(subscribers(other, exact).items[0]!.memberships.map((m) => m.listId)).toEqual([
    foreign.id,
  ]);
  expect(subscribers({ ...mailbox, imapHost: "elsewhere.example" }, exact).items).toEqual([]);
  expect(overview(mailbox, { offset: 0 }).directory).toEqual({ active: 2, unsubscribed: 0 });
  const weekly = ada.memberships.find((m) => m.listId === listId)!;
  const remove = { listId, memberId: weekly.id };
  expect(() => removeMember(other, remove)).toThrow();
  expect(() => addMembers(other, members)).toThrow();
  expect(() => removeMember(mailbox, { ...remove, listId: second.id })).toThrow(
    "Membership not found",
  );
  expect(subscribers(mailbox, { ...exact, listId, status: "active" }).items).toHaveLength(1);
  removeMember(mailbox, remove);
  expect(addMembers(mailbox, members).added).toBe(0);
  expect(subscribers(mailbox, { ...exact, status: "active" }).items).toHaveLength(1);
  expect(subscribers(mailbox, { ...exact, listId, status: "active" }).items).toHaveLength(0);
  expect(subscribers(mailbox, { ...exact, status: "unsubscribed" }).items).toHaveLength(0);
  removeMember(mailbox, {
    listId: second.id,
    memberId: ada.memberships.find((m) => m.listId === second.id)!.id,
  });
  expect(overview(mailbox, { offset: 0 }).directory).toEqual({ active: 1, unsubscribed: 1 });
  expect(subscribers(mailbox, { ...exact, status: "unsubscribed" }).items).toHaveLength(1);
  expect(overview(other, { offset: 0 }).directory).toEqual({ active: 2, unsubscribed: 0 });
  expect(db.select().from(schema.newsletterContact).all()).toHaveLength(4);
});

test("directory pagination counts people, even when every person joins multiple groups", () => {
  const emails = Array.from({ length: 31 }, (_, i) => "contact" + i + "@example.org");
  for (const name of ["Weekly", "Product"]) {
    const listId = createList(mailbox, { name }).id;
    addMembers(mailbox, { emails, listId, consent: true });
  }
  const first = subscribers(mailbox, membersInput.parse({}));
  const next = subscribers(mailbox, membersInput.parse({ offset: 25 }));
  expect(first.more).toBe(true);
  expect(next.more).toBe(false);
  expect(first.items).toHaveLength(25);
  const all = [...first.items, ...next.items];
  expect(all.every((m) => m.memberships.length === 2)).toBe(true);
  expect(all.map((m) => m.email).sort()).toEqual(emails.sort());
});

function schedule(owner: typeof mailbox, listId: string, at: number, active = 1) {
  const draft = saveDraft(owner, { listId, subject: "Release", body: "Hello" });
  changeCampaign(
    owner,
    {
      ...draft,
      action: "send",
      expectedAudience: { active, unsubscribed: 0 },
      scheduledAt: new Date(at).toISOString(),
    },
    origin,
  );
  return draft.id;
}

test("opt-out reports credit only the signed campaign once and cannot be reassigned", async () => {
  const listId = createList(mailbox, { name: "Updates" }).id;
  addMembers(mailbox, { listId, emails: ["jill@example.org"], consent: true });
  const at = Date.now() + 60_000;
  const first = schedule(mailbox, listId, at);
  const second = schedule(mailbox, listId, at + 30_000);
  for (const n of [0, 3000, 30_000, 33_000]) await runNewsletterPass(at + n);
  const [one, two] = mock.api.mock.calls.map(
    ([, init]) => JSON.parse(String(init?.body)).unsubscribeUrl as string,
  );
  const app = new Hono().route(unsubscribePrefix, unsubscribeRoutes);
  const post = (url: string) =>
    app.request(url, {
      method: "POST",
      body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
    });
  const report = (id: string) =>
    campaignDetails(mailbox, { id, offset: 0, result: "unsubscribed" });
  expect((await app.request(one!)).status).toBe(200);
  expect((await post(one!.replace(first, second))).status).toBe(404);
  expect(report(first).unsubscribed).toBe(0);
  for (const url of [two!, two!, one!]) expect((await post(url)).status).toBe(200);
  expect(report(first)).toMatchObject({ submitted: 1, total: 1, unsubscribed: 0, recipients: [] });
  expect(report(second)).toMatchObject({ submitted: 1, total: 1, unsubscribed: 1 });
  expect(report(second).recipients[0]!.email).toBe("jill@example.org");
  expect(
    overview(mailbox, { offset: 0 }).campaigns.find((c) => c.id === second)?.unsubscribed,
  ).toBe(1);
  expect(() => campaignDetails(other, { id: second, offset: 0, result: "unsubscribed" })).toThrow();
});

test("a second scheduled send on a busy mailbox leaves a worker available to other mailboxes", async () => {
  const at = Date.now() + 120_000;
  for (const [owner, dt] of [
    [mailbox, 0],
    [mailbox, 1],
    [other, 2],
  ] as const) {
    const listId = createList(owner, { name: "List " + dt }).id;
    addMembers(owner, { listId, emails: ["jill@example.org"], consent: true });
    schedule(owner, listId, at + dt);
  }
  await runNewsletterPass(at - 1);
  expect(mock.auth).not.toHaveBeenCalled();
  mock.auth.mockImplementationOnce(async () => {
    await runNewsletterPass(at + 3);
    await runNewsletterPass(at + 4);
  });
  await runNewsletterPass(at);
  expect(mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).from)).toEqual([
    other.email,
    mailbox.email,
  ]);
  await runNewsletterPass(at + 1000);
  expect(mock.api).toHaveBeenCalledTimes(2);
  await runNewsletterPass(at + 3000);
  await runNewsletterPass(at + 4000);
  expect(mock.api).toHaveBeenCalledTimes(3);
  expect(
    new Set(mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).idempotencyKey))
      .size,
  ).toBe(3);
});

test("the webmail router rejects signed-out sessions, stale tabs and another mailbox’s recipient data", async () => {
  const signedOut = newslettersRouter.createCaller(buildContext(null));
  await expect(signedOut.overview({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const asUser = (identity: typeof mailbox) =>
    newslettersRouter.createCaller(
      buildContext({
        ...identity,
        sessionId: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
  const first = asUser(mailbox);
  const second = asUser(other);
  const { mailboxId } = await first.overview({});
  const { mailboxId: secondId } = await second.overview({});
  expect(mailboxId).not.toBe(secondId);
  await expect(second.createList({ mailboxId, name: "Changed account" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const { id: listId } = await first.createList({ mailboxId, name: "Releases" });
  await first.addMembers({ mailboxId, listId, emails: ["jill@example.org"], consent: true });
  const saved = await first.save({ mailboxId, listId, subject: "Read this", body: "Hello" });
  await expect(second.subscribers({ mailboxId })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await second.subscribers({ mailboxId: secondId })).items).toEqual([]);
  await expect(
    second.addMembers({
      mailboxId: secondId,
      listId,
      consent: true,
      emails: ["other@example.org"],
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(second.campaign({ mailboxId: secondId, id: saved.id })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(second.change({ mailboxId, ...saved, action: "discard" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect((await first.campaign({ mailboxId, id: saved.id })).state).toBe("draft");
  expect(mock.api).not.toHaveBeenCalled();
});

test("a throttled newsletter cannot use a second campaign to bypass the mailbox cooldown", async () => {
  const listId = createList(mailbox, { name: "Updates" }).id;
  addMembers(mailbox, { listId, emails: ["jill@example.org"], consent: true });
  const at = Date.now() + 60_000;
  schedule(mailbox, listId, at);
  schedule(mailbox, listId, at + 1_000);
  mock.api.mockResolvedValueOnce(Response.json({}, { status: 429 }));
  await runNewsletterPass(at);
  await runNewsletterPass(at + 10_000);
  expect(mock.api).toHaveBeenCalledTimes(1);
  await runNewsletterPass(at + 60_000);
  expect(mock.api).toHaveBeenCalledTimes(2);
  expect(mock.native).not.toHaveBeenCalled();
});

function audience(owner: typeof mailbox, n = 1) {
  const { id } = createList(owner, { name: "Audience" });
  const emails = Array.from({ length: n }, (_, i) => "reader" + i + "@example.org");
  addMembers(owner, { listId: id, emails, consent: true });
  return id;
}

function hostedDomain(domain: string, workspace: string) {
  configureSending(
    domain,
    JSON.stringify({ apiOrigin: "https://api.openship.io", namespace: workspace }),
    "opsh_pat_example",
    "fixture",
  );
}

test("a directory import rolls back at the limit while an existing contact can still join another group", () => {
  env.NEWSLETTER_MAX_CONTACTS = 2;
  const listId = audience(mailbox);
  expect(() =>
    addMembers(mailbox, {
      listId,
      emails: ["new@example.org", "extra@example.org"],
      consent: true,
    }),
  ).toThrow(/subscriber limit/);
  expect(overview(mailbox, { offset: 0 }).directory.active).toBe(1);
  expect(overview(mailbox, { offset: 0 }).lists[0]!.active).toBe(1);
  addMembers(mailbox, { listId, emails: ["new@example.org"], consent: true });
  const second = createList(mailbox, { name: "Customers" }).id;
  expect(
    addMembers(mailbox, { listId: second, emails: ["new@example.org"], consent: true }).added,
  ).toBe(1);
  expect(overview(mailbox, { offset: 0 }).directory.active).toBe(2);
  expect(audience(other, 2)).toBeTruthy();
});

test("a prolonged competing write leaves the draft intact and returns a retryable conflict", () => {
  const { send, details } = draft();
  const otherConnection = new Database(env.SQLITE_PATH);
  try {
    otherConnection.exec("BEGIN IMMEDIATE");
    expect(send).toThrow(/queue is busy/);
    expect(details()).toMatchObject({ state: "draft", total: 0 });
  } finally {
    otherConnection.exec("ROLLBACK");
    otherConnection.close();
  }
  send();
  expect(details()).toMatchObject({ state: "scheduled", total: 2 });
});

test("scheduled and paused campaigns hold workspace capacity atomically, without exposing sibling queues", async () => {
  env.NEWSLETTER_MAX_CAMPAIGNS = 2;
  env.NEWSLETTER_MAX_PENDING = 2;
  const sibling = { ...other, email: "other@daily.example" };
  const separate = { ...other, email: "other@elsewhere.example" };
  hostedDomain("paper.example", "paper");
  hostedDomain("daily.example", "paper");
  hostedDomain("elsewhere.example", "another");
  const at = Date.now() + 60_000;
  const first = schedule(mailbox, audience(mailbox, 2), at, 2);
  const details = () => campaignDetails(mailbox, { id: first, offset: 0 });
  const list = audience(sibling);
  const saved = saveDraft(sibling, { listId: list, subject: "More", body: "News" });
  const send = () =>
    changeCampaign(
      sibling,
      {
        ...saved,
        action: "send",
        expectedAudience: { active: 1, unsubscribed: 0 },
        scheduledAt: new Date(at + 10_000).toISOString(),
      },
      origin,
    );
  expect(() => send()).toThrow(/queue capacity/);
  expect(campaignDetails(sibling, { id: saved.id, offset: 0 })).toMatchObject({
    state: "draft",
    total: 0,
  });
  changeCampaign(mailbox, { id: first, revision: details().revision, action: "pause" }, origin);
  expect(() => send()).toThrow(/queue capacity/);
  schedule(separate, audience(separate, 2), at + 30_000, 2);
  changeCampaign(
    mailbox,
    {
      id: first,
      revision: details().revision,
      action: "resume",
      scheduledAt: new Date(at).toISOString(),
    },
    origin,
  );
  setSystemTime(at);
  expect(overview(sibling, { offset: 0 }).queue.remaining).toBe(0);
  await runNewsletterPass();
  send();
  expect(() => schedule(sibling, list, at + 20_000)).toThrow(/Campaign limit/);
  expect(details().queue).toMatchObject({ remaining: 1, submittedLastMinute: 1 });
  expect(overview(sibling, { offset: 0 }).queue.submittedLastMinute).toBe(0);
  changeCampaign(mailbox, { id: first, revision: details().revision, action: "cancel" }, origin);
  expect(() => schedule(sibling, list, at + 20_000)).not.toThrow();
});

test("a throttle holds only the configured workspace and survives a second sender starting a campaign", async () => {
  hostedDomain("paper.example", "paper");
  hostedDomain("other.example", "another");
  const separate = { ...other, email: "other@other.example" };
  const at = Date.now() + 60_000;
  schedule(mailbox, audience(mailbox), at);
  setSystemTime(at);
  mock.api.mockResolvedValueOnce(
    Response.json(
      { code: "mail_throttled" },
      {
        status: 429,
        headers: { "Retry-After": "45" },
      },
    ),
  );
  await runNewsletterPass();
  schedule(other, audience(other), at + 2_000);
  schedule(separate, audience(separate), at + 3_000);
  setSystemTime(at + 10_000);
  await runNewsletterPass();
  await runNewsletterPass();
  expect(overview(other, { offset: 0 }).queue).toMatchObject({
    remaining: 1,
    retryAt: at + 45_000,
  });
  expect(overview(separate, { offset: 0 }).queue).toMatchObject({ remaining: 0, retryAt: null });
  expect(mock.api).toHaveBeenCalledTimes(2);
  setSystemTime(at + 45_000);
  await runNewsletterPass();
  expect(mock.api).toHaveBeenCalledTimes(3);
});

test("a full marketing queue delays the exact original submission while regular mail continues", async () => {
  hostedDomain("paper.example", "paper");
  const sender = { ...mailbox, email: "limited@paper.example" };
  const at = Date.now() + 60_000;
  const id = schedule(sender, audience(sender), at);
  const details = () => campaignDetails(sender, { id, offset: 0 });
  setSystemTime(at);
  mock.api.mockResolvedValueOnce(
    Response.json(
      { code: "mail_marketing_queue_full" },
      { status: 429, headers: { "Retry-After": "13" } },
    ),
  );
  await runNewsletterPass();
  expect(details()).toMatchObject({ submitted: 0, queue: { retryAt: at + 13_000, remaining: 1 } });
  const auth = mailboxAuth(sender);
  await deliverMailboxMessage(auth.smtp, auth.imap, {
    from: sender.email,
    to: ["reader@example.org"],
    subject: "Regular reply",
    text: "Your order: https://paper.example/order",
    html: '<a href="https://paper.example/order">Your order</a>',
  });
  setSystemTime(at + 12_999);
  await runNewsletterPass();
  expect(mock.api).toHaveBeenCalledTimes(2);
  const [first, reply] = mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(first).toMatchObject({
    category: "marketing",
    metadata: { campaign: id },
    idempotencyKey: expect.any(String),
    unsubscribeUrl: expect.stringContaining(origin),
  });
  expect(reply.subject).toBe("Regular reply");
  expect(reply.text).toContain("https://paper.example/order");
  expect(reply.html).toContain('href="https://paper.example/order"');
  expect(reply.category).toBeUndefined();
  expect(reply.listId).toBeUndefined();
  expect(reply.unsubscribeUrl).toBeUndefined();
  expect(reply.metadata?.campaign).toBeUndefined();
  setSystemTime(at + 13_000);
  await runNewsletterPass();
  expect(mock.api).toHaveBeenCalledTimes(3);
  expect(mock.api.mock.calls[2][1]?.body).toEqual(mock.api.mock.calls[0][1]?.body);
  expect(details()).toMatchObject({ submitted: 1, state: "completed" });
  expect(mock.native).not.toHaveBeenCalled();
});

test("a sibling throttle during IMAP authentication prevents the second API submission", async () => {
  hostedDomain("paper.example", "paper");
  const at = Date.now() + 60_000;
  schedule(mailbox, audience(mailbox), at);
  schedule(other, audience(other), at);
  setSystemTime(at);
  mock.api.mockResolvedValueOnce(
    Response.json(
      { code: "mail_throttled" },
      {
        status: 429,
        headers: { "Retry-After": "45" },
      },
    ),
  );
  mock.auth.mockImplementationOnce(async () => {
    await runNewsletterPass();
  });
  await runNewsletterPass();
  expect(mock.api).toHaveBeenCalledTimes(1);
  for (const owner of [mailbox, other]) {
    expect(overview(owner, { offset: 0 }).queue).toMatchObject({
      remaining: 1,
      retryAt: at + 45_000,
      submittedLastMinute: 0,
    });
  }
});

test("quota exhaustion pauses for review and never becomes a throttle retry", async () => {
  const { send, details } = draft();
  send();
  mock.api.mockResolvedValueOnce(
    Response.json(
      { code: "mail_quota_exhausted" },
      {
        status: 429,
        headers: { "Retry-After": "3" },
      },
    ),
  );
  const at = details().scheduledAt!;
  await runNewsletterPass(at);
  await runNewsletterPass(at + 60_000);
  expect(details()).toMatchObject({ state: "paused", submitted: 0, queue: { retryAt: null } });
  expect(mock.api).toHaveBeenCalledTimes(1);
});

test("a changed sending workspace cannot inherit a scheduled campaign", async () => {
  hostedDomain("paper.example", "first");
  const { send, details, saved } = draft();
  send();
  hostedDomain("paper.example", "second");
  await runNewsletterPass(details().scheduledAt!);
  expect(details()).toMatchObject({ state: "paused", submitted: 0 });
  expect(() =>
    changeCampaign(
      mailbox,
      {
        id: saved.id,
        revision: details().revision,
        action: "resume",
      },
      origin,
    ),
  ).toThrow(/workspace changed/);
  expect(mock.api).not.toHaveBeenCalled();
});

test("rolling throughput counts confirmed handoffs once and expires exactly at the minute boundary", async () => {
  const { send, details } = draft();
  send();
  const at = details().scheduledAt!;
  mock.api.mockRejectedValueOnce(new Error("timeout"));
  setSystemTime(at);
  await runNewsletterPass();
  expect(details().submittedLastMinute).toBe(0);
  setSystemTime(at + 15_000);
  await runNewsletterPass();
  expect(details().submittedLastMinute).toBe(1);
  mock.api.mockResolvedValueOnce(
    Response.json({ id: "refused", state: "suppressed" }, { status: 202 }),
  );
  setSystemTime(at + 18_000);
  await runNewsletterPass();
  expect(details()).toMatchObject({
    submitted: 1,
    rejected: 1,
    submittedLastMinute: 1,
    fullMinute: false,
  });
  setSystemTime(at + 74_999);
  expect(details().queue.submittedLastMinute).toBe(1);
  setSystemTime(at + 75_000);
  expect(details()).toMatchObject({ submittedLastMinute: 0, fullMinute: true });
  expect(details().queue.submittedLastMinute).toBe(0);
});

test("three simultaneous campaigns rotate through one mailbox budget, including turns at the minute boundary", async () => {
  const owner = { ...mailbox, email: "rotate@paper.example" };
  const list = audience(owner, 10);
  const at = Date.now() + 60_000;
  const ids = Array.from({ length: 3 }, () => schedule(owner, list, at, 10));
  const queue = () => overview(owner, { queueOnly: true, offset: 0 });
  expect(queue().queue.campaigns).toBe(0);
  for (let i = 0; i < 24; i++) {
    const now = at + i * 2500;
    setSystemTime(now);
    await runNewsletterPass(now);
    await runNewsletterPass(now + 2499);
    expect(mock.api).toHaveBeenCalledTimes(i + 1);
  }
  const turns = mock.api.mock.calls.map(
    ([, init]) => JSON.parse(String(init?.body)).metadata.campaign,
  );
  expect(new Set(turns.slice(0, 3))).toEqual(new Set(ids));
  for (let i = 3; i < 24; i++) expect(turns[i]).toBe(turns[i - 3]);
  expect(queue().queue).toMatchObject({
    campaigns: 3,
    remaining: 6,
    perMinute: 24,
    mailboxPerMinute: 30,
  });
  expect(queue().campaigns.map((c) => c.submitted)).toEqual([8, 8, 8]);
  expect(queue().queue.submittedLastMinute).toBe(24);
  for (const id of ids)
    expect(campaignDetails(owner, { id, offset: 0 }).submittedLastMinute).toBe(8);
  const auth = mailboxAuth(owner);
  const regular = () =>
    deliverMailboxMessage(auth.smtp, auth.imap, {
      from: owner.email,
      to: ["reader@example.org"],
      subject: "Regular reply",
      text: "Thanks!",
    });
  for (let n = 0; n < 6; n++) await regular();
  await expect(regular()).rejects.toBeInstanceOf(SendingThrottled);
  expect(mock.api).toHaveBeenCalledTimes(30);
  for (let i = 24; i < 30; i++) {
    setSystemTime(at + i * 2500);
    await runNewsletterPass();
  }
  expect(queue().queue).toMatchObject({ campaigns: 0, remaining: 0 });
  expect(queue().campaigns).toEqual([]);
  expect(overview(owner, { offset: 0 }).campaigns.every((c) => c.state === "completed")).toBe(true);
  expect(mock.api).toHaveBeenCalledTimes(36);
});

test("Retry-After covers new and resumed campaigns while a different mailbox can send", async () => {
  const list = audience(mailbox);
  const at = Date.now() + 60_000;
  const id = schedule(mailbox, list, at);
  const details = () => campaignDetails(mailbox, { id, offset: 0 });
  setSystemTime(at);
  mock.api.mockResolvedValueOnce(
    Response.json(
      { code: "mail_throttled" },
      {
        status: 429,
        headers: { "Retry-After": "90" },
      },
    ),
  );
  await runNewsletterPass();
  expect(details().queue.retryAt).toBe(at + 90_000);
  changeCampaign(mailbox, { id, revision: details().revision, action: "pause" }, origin);
  expect(details().queue.campaigns).toBe(0);
  schedule(mailbox, list, at + 2_000);
  changeCampaign(mailbox, { id, revision: details().revision, action: "resume" }, origin);
  schedule(other, audience(other), at + 3_000);
  setSystemTime(at + 20_000);
  await runNewsletterPass();
  expect(overview(other, { offset: 0 }).queue).toMatchObject({
    campaigns: 0,
    remaining: 0,
    retryAt: null,
  });
  expect(details().queue).toMatchObject({ campaigns: 2, remaining: 2, retryAt: at + 90_000 });
  await runNewsletterPass(at + 89_999);
  expect(mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).from)).toEqual([
    mailbox.email,
    other.email,
  ]);
  setSystemTime(at + 90_000);
  await runNewsletterPass();
  expect(mock.api).toHaveBeenCalledTimes(3);
  expect(details().queue).toMatchObject({ campaigns: 1, remaining: 1, retryAt: null });
});

test("queue totals span pages, exclude other mailboxes and future, paused and cancelled work", () => {
  const list = audience(mailbox);
  const at = Date.now() + 180_000;
  const ids = Array.from({ length: 28 }, (_, i) => {
    if (i && i % 10 === 0) setSystemTime(Date.now() + 60_000);
    return schedule(mailbox, list, at);
  });
  schedule(mailbox, list, at + 100_000);
  schedule(other, audience(other), at);
  setSystemTime(at);
  for (const [i, action] of (["pause", "cancel"] as const).entries())
    changeCampaign(mailbox, { id: ids[i]!, action, revision: 2 }, origin);
  const read = (offset: number) => overview(mailbox, { offset, queueOnly: true });
  const first = read(0);
  const last = read(25);
  expect(first.queue).toMatchObject({ remaining: 26, campaigns: 26 });
  expect(first.stats.scheduled).toBe(1);
  expect(first.campaigns.every((row) => row.queued)).toBe(true);
  expect(first.more).toBe(true);
  expect(last.campaigns).toHaveLength(1);
  expect(last.queue).toEqual(first.queue);
  expect(overview(other, { offset: 0, queueOnly: true }).queue.remaining).toBe(1);
});

test("a transient error retries only its campaign and preserves its submission key", async () => {
  const list = audience(mailbox);
  const at = Date.now() + 60_000;
  const id = schedule(mailbox, list, at);
  const second = schedule(mailbox, list, at + 1);
  mock.api.mockRejectedValueOnce(new Error("timeout"));
  await runNewsletterPass(at);
  await runNewsletterPass(at + 2500);
  await runNewsletterPass(at + 14_999);
  expect(mock.api).toHaveBeenCalledTimes(2);
  await runNewsletterPass(at + 15_000);
  const bodies = mock.api.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies.map((body) => body.metadata.campaign)).toEqual([id, second, id]);
  expect(bodies[2].idempotencyKey).toBe(bodies[0].idempotencyKey);
});
