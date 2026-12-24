import { describe, it, expect } from "bun:test";
import { signInSchema } from "../src/lib/schemas";
import { formatFromAddress } from "../src/trpc/routes/mail";
import { settingsRouter } from "../src/trpc/routes/settings";
import { buildContext } from "../src/ctx";
import { mailboxSender, prepareMessage } from "../src/mail/messages";
import { composeRfc822 } from "../src/lib/smtp";
import { configureSending } from "../src/mail/sending-settings";
import { simpleParser } from "mailparser";

describe("Webmail From display name", () => {
  const mailbox = {
    sessionId: "sender-test", email: "alex@sender.test", name: null,
    expiresAt: new Date(Date.now() + 60_000), password: "test",
    imapHost: "imap.sender.test", imapPort: 993, smtpHost: "smtp.sender.test", smtpPort: 587,
  };

  it.each([
    ["support@openship.io", "OpenShip Support"],
    ["noreply@openship.io", "OpenShip"],
    ["support@customer.test", ""],
  ])("uses the mailbox default for %s in settings, compose, and the delivered header", async (email, name) => {
    const session = { ...mailbox, email };
    const settings = settingsRouter.createCaller(buildContext(session));
    expect((await settings.get()).settings.senderDisplayName).toBe(name);
    expect((await settings.save({ language: "fr" })).settings.senderDisplayName).toBe(name);
    expect(mailboxSender(session).name).toBe(name);
    const input = { to: ["reader@example.org"], subject: "Hello", text: "Hello" };
    const { from, message } = await prepareMessage(session, input);
    const parsed = await simpleParser(await composeRfc822({ ...message, from }));
    expect(parsed.from?.value[0]).toEqual({ address: email, name });

    expect(mailboxSender({ ...session, name: "Signed-in name" }).name).toBe("Signed-in name");
    await settings.save({ senderDisplayName: "Chosen name" });
    expect(mailboxSender(session).name).toBe("Chosen name");
    expect((await prepareMessage(session, { ...input, fromName: "One reply" })).from).toBe(`"One reply" <${email}>`);
    await settings.save({ senderDisplayName: "" });
    expect((await prepareMessage(session, input)).from).toBe(email);
  });

  it("uses the signed-in mailbox preference in the composer and in the outgoing MIME", async () => {
    const caller = settingsRouter.createCaller(buildContext(mailbox));
    const name = 'Zoë "Z" from Support';
    await caller.save({ senderDisplayName: name });
    expect(mailboxSender(mailbox).name).toBe(name);
    expect(mailboxSender({ ...mailbox, email: "other@sender.test" }).name).toBe("");
    const input = { to: ["reader@example.org"], subject: "Receipt", text: "Hello" };
    const { from, message } = await prepareMessage(mailbox, input);
    const mail = await simpleParser(await composeRfc822({ ...message, from }));
    expect(mail.from?.value[0]).toEqual({ name, address: mailbox.email });
    expect(mail.subject).toBe("Receipt");
    await expect(prepareMessage(mailbox, { ...input, fromEmail: "other@sender.test" })).rejects.toThrow();
    await expect(caller.save({ senderDisplayName: "Team\nSupport" })).rejects.toThrow();
    await caller.save({ senderDisplayName: "" });
    expect((await prepareMessage(mailbox, input)).from).toBe(mailbox.email);
  });

  it("keeps the same sender when a mailbox uses managed delivery", async () => {
    const managed = { ...mailbox, email: "alex@managed-sender.test", name: null };
    configureSending("managed-sender.test", "namespace-test", "test-key", "test-id");
    const caller = settingsRouter.createCaller(buildContext(managed));
    const input = { to: ["reader@example.org"], subject: "Receipt", text: "Hello" };
    expect((await prepareMessage(managed, input)).from).toBe(managed.email);
    await caller.save({ senderDisplayName: "أسامة from OpenShip" });
    expect(mailboxSender(managed).name).toBe("أسامة from OpenShip");
    expect((await prepareMessage(managed, input)).from).toBe(`"أسامة from OpenShip" <${managed.email}>`);
    const custom = await prepareMessage(managed, { ...input, fromName: 'Zoë "Support"' });
    const mail = await simpleParser(await composeRfc822({ ...custom.message, from: custom.from }));
    expect(mail.from?.value[0]).toEqual({ name: 'Zoë "Support"', address: managed.email });
    expect((await prepareMessage(managed, { ...input, fromName: "" })).from).toBe(managed.email);
    expect(mailboxSender(managed).name).toBe("أسامة from OpenShip");
    await expect(prepareMessage(managed, { ...input, fromName: "Team", fromEmail: "other@managed-sender.test" })).rejects.toThrow();
    await caller.save({ senderDisplayName: "" });
    expect((await prepareMessage({ ...managed, name: "Old name" }, input)).from).toBe(managed.email);
  });
  describe("signInSchema", () => {
    it("accepts name in sign-in input", () => {
      const parsed = signInSchema.parse({
        email: "user@example.com",
        password: "secretpassword",
        name: "Bikram C",
      });
      expect(parsed.name).toBe("Bikram C");
    });

    it("works when name is omitted", () => {
      const parsed = signInSchema.parse({
        email: "user@example.com",
        password: "secretpassword",
      });
      expect(parsed.name).toBeUndefined();
    });
  });

  describe("formatFromAddress", () => {
    it("formats bare email with session display name", () => {
      const from = formatFromAddress(undefined, "user@example.com", "Bikram C");
      expect(from).toBe('"Bikram C" <user@example.com>');
    });

    it("sanitizes special characters in session display name", () => {
      const from = formatFromAddress(undefined, "user@example.com", "Bikram <C>");
      expect(from).toBe('"Bikram C" <user@example.com>');
    });

    it("falls back to bare address when session name is missing or empty", () => {
      expect(formatFromAddress(undefined, "user@example.com", null)).toBe("user@example.com");
      expect(formatFromAddress(undefined, "user@example.com", "")).toBe("user@example.com");
    });

    it("preserves explicitly formatted fromEmail input", () => {
      const from = formatFromAddress(
        '"Custom Name" <custom@example.com>',
        "user@example.com",
        "Bikram C",
      );
      expect(from).toBe('"Custom Name" <custom@example.com>');
    });
  });
});
