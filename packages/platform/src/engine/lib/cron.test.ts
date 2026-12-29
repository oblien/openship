import { defaultRepeatStrategy, getNextMillis } from "bullmq";
import { describe, expect, it } from "vitest";
import { parseCron } from "./cron";

describe("recurring schedules", () => {
  const options = { currentDate: new Date("2026-09-01T00:00:00Z"), tz: "UTC" };

  it.each([
    ["0 9 1-31 * MON", "2026-09-07T09:00:00.000Z"],
    ["0 9 15 * 1-7", "2026-09-15T09:00:00.000Z"],
    ["0 9 * * THU#2", "2026-09-10T09:00:00.000Z"],
    ["0 9 1 * MON#2", "2026-09-14T09:00:00.000Z"],
    ["0 9 1,9 * MON#2", "2026-09-09T09:00:00.000Z"],
    ["0 9 * * THUL", "2026-09-24T09:00:00.000Z"],
    ["0 9 L * *", "2026-09-30T09:00:00.000Z"],
    ["0-10/5,5 9 * * SUN,7", "2026-09-06T09:00:00.000Z"],
    ["15 * * * * *", "2026-09-01T00:00:15.000Z"],
  ])("keeps in-process and BullMQ schedules aligned for %s", (cron, next) => {
    const schedule = parseCron(cron, options);
    expect(schedule.next().toISOString()).toBe(next);
    const repeat = { pattern: schedule.toString(), tz: options.tz };
    const millis = options.currentDate.getTime();
    expect(getNextMillis(millis, repeat)).toBe(Date.parse(next));
    expect(defaultRepeatStrategy(millis, repeat)).toBe(Date.parse(next));
  });

  it("shifts a skipped Cairo midnight into the next hour and resumes normal wall time", () => {
    const schedule = parseCron("19 */6 * * *", {
      currentDate: new Date("2026-04-23T21:59:00Z"),
      tz: "Africa/Cairo",
    });
    expect(schedule.next().toISOString()).toBe("2026-04-23T22:19:00.000Z");
    expect(schedule.next().toISOString()).toBe("2026-04-24T03:19:00.000Z");
  });

  it("collapses overlapping minutes and weekday aliases into one tick each", () => {
    const schedule = parseCron("0-10/5,5 9 * * SUN,7", options);
    expect(schedule.take(4).map((date) => date.toISOString())).toEqual([
      "2026-09-06T09:00:00.000Z",
      "2026-09-06T09:05:00.000Z",
      "2026-09-06T09:10:00.000Z",
      "2026-09-13T09:00:00.000Z",
    ]);
  });

  it.each(["H 9 * * *", "H(0-20)/5 9 * * *", "0 9 LW * *", "5,5,60 9 * * *"])(
    "rejects unsupported or invalid %s",
    (cron) => expect(() => parseCron(cron, options)).toThrow(),
  );
});
