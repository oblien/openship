import { describe, expect, it } from "bun:test";
import { getReplyDefaults } from "./reply-defaults";

const message = {
  sender: { email: "sender@example.com" },
  to: [{ email: "me@example.com" }, { email: "teammate@example.com" }],
  cc: [{ email: "copy@example.com" }, { email: "ME@example.com" }],
  subject: "Project update",
};

describe("getReplyDefaults", () => {
  it("addresses a reply to the sender and preserves a reply subject", () => {
    expect(getReplyDefaults(message, "reply", ["me@example.com"])).toEqual({
      to: ["sender@example.com"],
      cc: [],
      subject: "Re: Project update",
    });
  });

  it("addresses reply-all without the current user or duplicate recipients", () => {
    expect(getReplyDefaults(message, "replyAll", ["me@example.com"])).toEqual({
      to: ["sender@example.com", "teammate@example.com"],
      cc: ["copy@example.com"],
      subject: "Re: Project update",
    });
  });

  it("replies to an external recipient when the original sender is the current user", () => {
    expect(
      getReplyDefaults({ ...message, sender: { email: "me@example.com" } }, "reply", [
        "me@example.com",
      ]),
    ).toMatchObject({ to: ["teammate@example.com"] });
  });

  it("does not duplicate an existing subject prefix", () => {
    expect(
      getReplyDefaults({ ...message, subject: "Re: Project update" }, "reply", ["me@example.com"])
        .subject,
    ).toBe("Re: Project update");
  });

  it("excludes aliases and deduplicates recipients across To and Cc", () => {
    expect(getReplyDefaults({
      ...message,
      to: [...message.to, { email: "SENDER@example.com" }, { email: "alias@example.com" }],
      cc: [...message.cc, { email: "TEAMMATE@example.com" }, { email: "COPY@example.com" }],
    }, "replyAll", ["me@example.com", "ALIAS@example.com"])).toEqual({
      to: ["sender@example.com", "teammate@example.com"],
      cc: ["copy@example.com"],
      subject: "Re: Project update",
    });
  });

  it("keeps forwarding recipients empty and preserves an existing prefix", () => {
    expect(getReplyDefaults({ ...message, subject: "Fwd: Project update" }, "forward", []))
      .toEqual({ to: [], cc: [], subject: "Fwd: Project update" });
  });

  it("prefers Reply-To over From for reply and reply-all", () => {
    const formMessage = {
      sender: { email: "noreply@example.com" },
      replyTo: "visitor@example.org",
      to: [{ email: "support@example.com" }, { email: "team@example.com" }],
      cc: [{ email: "ops@example.com" }, { email: "VISITOR@example.org" }],
      subject: "Support request",
    };

    expect(getReplyDefaults(formMessage, "reply", ["support@example.com"])).toEqual({
      to: ["visitor@example.org"],
      cc: [],
      subject: "Re: Support request",
    });

    expect(getReplyDefaults(formMessage, "replyAll", ["support@example.com"])).toEqual({
      to: ["visitor@example.org", "team@example.com"],
      cc: ["ops@example.com"],
      subject: "Re: Support request",
    });
  });

  it("supports multiple Reply-To addresses and filters own aliases", () => {
    expect(
      getReplyDefaults(
        {
          ...message,
          sender: { email: "noreply@service.example" },
          replyTo:
            '"Doe, Jane" <jane@partner.example>, alias@example.com, Bob <bob@partner.example>',
        },
        "reply",
        ["me@example.com", "ALIAS@example.com"],
      ),
    ).toEqual({
      to: ["jane@partner.example", "bob@partner.example"],
      cc: [],
      subject: "Re: Project update",
    });
  });

  it("falls back to sender or external To when Reply-To only contains own addresses or is invalid", () => {
    expect(
      getReplyDefaults({ ...message, replyTo: "me@example.com, ALIAS@example.com" }, "reply", [
        "me@example.com",
        "alias@example.com",
      ]),
    ).toMatchObject({ to: ["sender@example.com"], cc: [] });

    expect(
      getReplyDefaults(
        { ...message, sender: { email: "me@example.com" }, replyTo: "me@example.com" },
        "reply",
        ["me@example.com"],
      ),
    ).toMatchObject({ to: ["teammate@example.com"], cc: [] });

    expect(
      getReplyDefaults({ ...message, replyTo: "not-an-address" }, "reply", ["me@example.com"]),
    ).toMatchObject({ to: ["sender@example.com"], cc: [] });
  });

  it("keeps forwarding recipients empty even when Reply-To is present", () => {
    expect(
      getReplyDefaults({ ...message, replyTo: "visitor@example.com" }, "forward", [
        "me@example.com",
      ]),
    ).toEqual({ to: [], cc: [], subject: "Fwd: Project update" });
  });
});
