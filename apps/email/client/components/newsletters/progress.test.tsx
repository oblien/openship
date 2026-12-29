import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CampaignLimits, CampaignProgress, QueueRate, SubmissionPace, pendingCount, percentage } from "./progress";

const counts = {
  total: 100,
  submitted: 61,
  rejected: 3,
  skipped: 1,
  unconfirmed: 2,
  unsubscribed: 7,
};

describe("newsletter progress", () => {
  test("uses the worker rate and explains what happens at each plan limit", () => {
    const html = renderToStaticMarkup(<CampaignLimits perMinute={12} />);
    expect(html).toContain("12 sends per minute");
    expect(html).toContain("your mail plan");
    expect(html).toContain("retry automatically");
    expect(html).toContain("pause the campaign");
  });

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

  test("estimates from observed submissions only after a minute and hides a stalled estimate", () => {
    const pace = (remaining: number, submittedLastMinute: number, fullMinute = true) =>
      renderToStaticMarkup(
        <SubmissionPace remaining={remaining} sample={{ submittedLastMinute, fullMinute }} />,
      );
    expect(pace(125, 18)).toContain("18 submitted in the last minute");
    expect(pace(125, 18)).toContain("About 7m left");
    expect(pace(600, 10)).toContain("About 1h left");
    expect(pace(605, 10)).toContain("About 1h 1m left");
    for (const result of [pace(5, 1, false), pace(0, 10), pace(15, 0)])
      expect(result).not.toContain("About");
  });

  test("shows the mailbox rate once across campaigns and the server retry time during a hold", () => {
    const queue = {
      campaigns: 2,
      submittedLastMinute: 18,
      fullMinute: true,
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
