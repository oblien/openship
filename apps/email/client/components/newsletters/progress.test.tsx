import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CampaignProgress, QueueRate, pendingCount, percentage } from "./progress";

const counts = {
  total: 100,
  submitted: 61,
  rejected: 3,
  skipped: 1,
  unconfirmed: 2,
  unsubscribed: 7,
};

describe("newsletter progress", () => {
  test("counts final outcomes once and keeps unfinished recipients visible", () => {
    expect(pendingCount(counts)).toBe(33);
    const html = renderToStaticMarkup(
      <CampaignProgress campaign={{ ...counts, state: "sending" }} detail />,
    );
    expect(html).toContain('aria-valuetext="67 of 100 processed"');
    expect(html).toContain("67% processed");
    expect(html).toContain('aria-valuenow="67"');
    expect(html).toContain('aria-valuemax="100"');
  });

  test("reserves 100% for a finished queue, independent of recipient acceptance", () => {
    expect(percentage(9999, 10_000)).toBe(">99.9%");
    expect(percentage(1, 10_000)).toBe("<0.1%");
    expect(percentage(0, 0)).toBe("0%");
    const html = renderToStaticMarkup(
      <CampaignProgress campaign={{ ...counts, total: 67, state: "completed" }} />,
    );
    expect(html).toContain("100%");
    expect(html).toContain("61 submitted");
  });

  test("shows the mailbox rate once across campaigns and the server retry time during a hold", () => {
    const queue = {
      campaigns: 2,
      remaining: 125,
      perMinute: 24,
      mailboxPerMinute: 30,
      retryAt: null,
    };
    expect(renderToStaticMarkup(<QueueRate queue={queue} />)).toContain(
      "2 campaigns share up to 24/min",
    );
    expect(
      renderToStaticMarkup(<QueueRate queue={{ ...queue, retryAt: 1797590515434 }} />),
    ).toContain("Rate limited");
  });
});
