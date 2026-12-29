import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as imap from "../src/lib/imap";
import { getThread } from "../src/lib/imap-driver";

const auth = {
  host: "imap.example.test",
  port: 993,
  user: "support@example.com",
  pass: "test-only",
};

afterEach(() => mock.restore());

async function fetchRawMessage(source: string, envelope: Record<string, unknown> = {}) {
  const release = mock(() => {});
  const client = {
    mailbox: { uidValidity: 1 },
    getMailboxLock: async () => ({ release }),
    fetchOne: async () => ({
      uid: 1,
      envelope: {
        messageId: "<msg-1@example.test>",
        subject: "Contact form",
        from: [{ name: "Support Form", address: "noreply@example.com" }],
        to: [{ name: "Support", address: "support@example.com" }],
        ...envelope,
      },
      flags: new Set<string>(),
      source: Buffer.from(source, "utf8"),
    }),
  };
  spyOn(imap, "withImap").mockImplementation(async (_auth, fn) => fn(client as never));
  return getThread(auth, "uid:1", "inbox");
}

describe("getThread Reply-To extraction", () => {
  it("populates replyTo from a single RFC 5322 Reply-To header", async () => {
    const thread = await fetchRawMessage(
      [
        "From: Support Form <noreply@example.com>",
        "Reply-To: Alex Visitor <visitor@example.org>",
        "To: support@example.com",
        "Subject: Contact form",
        "Message-ID: <msg-1@example.test>",
        "",
        "Need help linking my account.",
      ].join("\r\n"),
      { replyTo: [{ name: "Alex Visitor", address: "visitor@example.org" }] },
    );

    expect(thread?.latest.sender.email).toBe("noreply@example.com");
    expect(thread?.latest.replyTo).toBe("visitor@example.org");
    expect(thread?.replyTo).toBe("visitor@example.org");
  });

  it("extracts and deduplicates multiple Reply-To addresses including quoted commas and groups", async () => {
    const thread = await fetchRawMessage(
      [
        "From: Partner Portal <noreply@service.example>",
        'Reply-To: "Doe, Jane" <jane@partner.example>, Bob <bob@partner.example>, JANE@partner.example, Team: ops@partner.example;',
        "To: support@example.com",
        "Subject: Partnership inquiry",
        "Message-ID: <msg-1@example.test>",
        "",
        "Let us chat.",
      ].join("\r\n"),
    );

    expect(thread?.latest.replyTo).toBe(
      "jane@partner.example, bob@partner.example, ops@partner.example",
    );
    expect(thread?.replyTo).toBe("jane@partner.example, bob@partner.example, ops@partner.example");
  });

  it("keeps complete mailboxes on either side of invalid Reply-To entries", async () => {
    const thread = await fetchRawMessage(
      [
        "From: Form <noreply@example.org>",
        "Reply-To: Nora O'Neil <nora.o'neil@example.org>, bad@local, bad@@example.org, Team: ops@example.org;",
        "To: support@example.com",
        "",
        "Hello",
      ].join("\r\n"),
    );

    expect(thread?.latest.replyTo).toBe("nora.o'neil@example.org, ops@example.org");
    expect(thread?.replyTo).toBe(thread?.latest.replyTo);
  });

  it("omits Reply-To when none of the mailboxes can be used", async () => {
    const thread = await fetchRawMessage(
      "From: sender@example.org\r\nReply-To: bad@local, bad@@example.org\r\n\r\nHello",
    );
    expect(thread?.latest.replyTo).toBeUndefined();
    expect(thread?.replyTo).toBeUndefined();
  });

  it("omits replyTo when the message has no Reply-To header even if IMAP ENVELOPE mirrors From", async () => {
    const thread = await fetchRawMessage(
      [
        "From: Jordan Smith <jordan@example.org>",
        "To: support@example.com",
        "Subject: Weekly status update",
        "Message-ID: <msg-1@example.test>",
        "",
        "No Reply-To header here.",
      ].join("\r\n"),
      // RFC 3501 §7.4.2 mandates ENVELOPE reply-to defaults to From when absent.
      {
        from: [{ name: "Jordan Smith", address: "jordan@example.org" }],
        replyTo: [{ name: "Jordan Smith", address: "jordan@example.org" }],
      },
    );

    expect(thread?.latest.replyTo).toBeUndefined();
    expect(thread?.replyTo).toBeUndefined();
  });

  it("omits replyTo when the Reply-To header is empty", async () => {
    const thread = await fetchRawMessage(
      [
        "From: noreply@example.com",
        "Reply-To:   ",
        "To: support@example.com",
        "Subject: Empty reply-to",
        "Message-ID: <msg-1@example.test>",
        "",
        "Body",
      ].join("\r\n"),
    );

    expect(thread?.latest.replyTo).toBeUndefined();
    expect(thread?.replyTo).toBeUndefined();
  });
});
