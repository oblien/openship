import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getReplyDefaults } from "../../lib/reply-defaults";
import { RecipientDetails } from "./recipient-details";

it("shows the same complete addresses that Reply and Reply All select", () => {
  const emails = ["nora.o'neil@example.org", "ops@example.org"];
  const message = { sender: { email: "noreply@example.org" }, replyTo: emails.join(", ") };
  const details = renderToStaticMarkup(
    <RecipientDetails label="Reply To" recipients={message.replyTo} />,
  );

  expect(details).toContain("nora.o&#x27;neil@example.org, ops@example.org");
  expect(getReplyDefaults(message, "reply", []).to).toEqual(emails);
  expect(getReplyDefaults(message, "replyAll", []).to).toEqual(emails);
});

it("preserves structured addresses and skips empty rows", () => {
  const to = [{ email: "nora.o'neil@example.org" }];
  expect(renderToStaticMarkup(<RecipientDetails label="To" recipients={to} />)).toContain(
    "nora.o&#x27;neil@example.org",
  );
  expect(renderToStaticMarkup(<RecipientDetails label="Reply To" />)).toBe("");
  expect(renderToStaticMarkup(<RecipientDetails label="Cc" recipients={[]} />)).toBe("");
});
