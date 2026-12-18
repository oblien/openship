import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { db, schema } from "../src/db";
import { env } from "../src/env";
import * as imap from "../src/lib/imap";
import * as smtp from "../src/lib/smtp";
import { configureSending } from "../src/mail/sending-settings";
import {
  addMembers,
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
const previous = { host: env.DEFAULT_IMAP_HOST, port: env.DEFAULT_IMAP_PORT };
const setup = () => {
  const auth = spyOn(imap, "withImap").mockResolvedValue(undefined);
  const native = spyOn(smtp, "sendMail").mockRejectedValue(new Error("No SMTP"));
  const api = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ id: "receipt", state: "queued" }, { status: 202 }),
  );
  return { auth, native, api };
};
let mock: ReturnType<typeof setup>;
beforeEach(() => {
  env.DEFAULT_IMAP_HOST = mailbox.imapHost;
  env.DEFAULT_IMAP_PORT = mailbox.imapPort;
  configureSending("paper.example", "https://api.openship.io", "opsh_pat_example", "fixture");
  mock = setup();
});
afterEach(() => {
  for (const spy of Object.values(mock)) spy.mockRestore();
  env.DEFAULT_IMAP_HOST = previous.host;
  env.DEFAULT_IMAP_PORT = previous.port;
  for (const table of [
    schema.newsletterDelivery,
    schema.newsletterCampaign,
    schema.newsletterMember,
    schema.newsletterList,
  ])
    db.delete(table).run();
  db.delete(schema.sendingDomain).run();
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
  removeMember(mailbox, { listId, memberId: member.id });
  addMembers(mailbox, { listId, emails: ["new@example.org"], consent: true });
  expect(send).toThrow("mailing list changed");
  expect(details()).toMatchObject({ state: "draft", total: 0 });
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
      removeMember(mailbox, { listId, memberId: member.id });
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

test("marketing refusal pauses the whole campaign and never falls back to SMTP", async () => {
  const { send, details } = draft();
  send();
  mock.api.mockResolvedValueOnce(Response.json({ code: "mail_marketing_paused" }, { status: 403 }));
  const at = details().scheduledAt!;
  await runNewsletterPass(at);
  await runNewsletterPass(at + 30_000);
  expect(details()).toMatchObject({ state: "paused", submitted: 0 });
  expect(details().issue).toMatch(/marketing is paused/i);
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
