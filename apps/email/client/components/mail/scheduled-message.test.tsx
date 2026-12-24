import { expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ScheduledMessage } from "./scheduled-message";

type Item = ComponentProps<typeof ScheduledMessage>["item"];
const dueAt = Date.UTC(2027, 2, 9, 11, 30);
const updatedAt = dueAt + 60_000;
const noop = () => {};

function row(overrides: Partial<Item> = {}) {
  const item: Item = {
    id: "scheduled-1",
    subject: "Studio update",
    to: ["alex@example.test"],
    revision: 1,
    kind: "send",
    state: "pending",
    createdAt: dueAt - 60_000,
    updatedAt,
    dueAt,
    error: null,
    grantId: null,
    ...overrides,
  };
  return renderToStaticMarkup(
    <ScheduledMessage
      item={item}
      selected
      onSelect={noop}
      onEdit={noop}
      actions={{ busy: false, cancel: noop, remove: noop, reschedule: noop }}
    />,
  );
}

it("keeps the review button and quick actions separate and shows the exact scheduled time", () => {
  const html = row();
  expect(html).toContain('aria-label="Review Studio update"');
  expect(html).toContain('aria-pressed="true"');
  expect(html).toContain("alex@example.test");
  expect(html).toContain(new Date(dueAt).toISOString());
  expect(html.indexOf("</button>")).toBeLessThan(
    html.indexOf('aria-label="Actions for Studio update"'),
  );
});

it("uses completion time in history and preserves delivery warnings", () => {
  for (const state of ["done", "cancelled"] as const) {
    const html = row({ state });
    expect(html).toContain(new Date(updatedAt).toISOString());
    expect(html).toContain(state === "done" ? "Sent" : "Cancelled");
  }
  const html = row({ state: "uncertain", error: "Check delivery before retrying." });
  expect(html).toContain("Delivery unconfirmed");
  expect(html).toContain("Check delivery before retrying.");
});

it("distinguishes proposals awaiting review from messages already being processed", () => {
  const proposal = row({ state: "approval", grantId: "agent" });
  expect(proposal).toContain("Needs approval");
  expect(proposal).not.toContain("<time");
  expect(row({ state: "running" })).not.toContain("Actions for");
});
