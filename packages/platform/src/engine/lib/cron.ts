import { CronExpressionParser, CronMonth, type CronExpressionOptions } from "cron-parser";

const units = ["second", "minute", "hour", "dayOfMonth", "month", "dayOfWeek"] as const;

/** Use the same schedule for validation, dispatch, and next-run previews. */
export function parseCron(expression: string, options?: CronExpressionOptions) {
  // The v5 H token picks a fresh random value on each parse. Neither it nor
  // the new LW token is supported by the existing recurring job schedules.
  if (/H|LW/.test(expression.replace(/thu/gi, ""))) {
    throw new Error("Unsupported cron token");
  }
  const parsed = parseLists(expression, options);
  const { dayOfMonth, month, dayOfWeek } = parsed.fields;
  if (dayOfMonth.isWildcard || dayOfWeek.isWildcard) return parsed;

  // v4 treated a full day range as a wildcard. Otherwise a persisted
  // "1-31 * MON" would run every day after the upgrade.
  const longestMonth = Math.max(...month.values.map((m) => CronMonth.daysInMonth[m - 1]!));
  const fullMonth = dayOfMonth.values.length >= longestMonth && !dayOfMonth.hasLastChar;
  const fullWeek = dayOfWeek.values.length === 8 && !dayOfWeek.hasLastChar;
  const week = dayOfMonth.hasLastChar ? 0 : dayOfWeek.nthDay;
  if (!fullMonth && !fullWeek && !week) return parsed;
  const fields = parsed.toString().trim().split(/\s+/);
  if (fullMonth) fields[fields.length - 3] = "*";
  else if (week) {
    // v4 applied # to both day fields. Retain only dates in that week so
    // "1 * MON#2" keeps running on the second Monday alone.
    const days = dayOfMonth.values.filter(
      (day) => typeof day === "number" && Math.ceil(day / 7) === week,
    );
    fields[fields.length - 3] = days.join(",") || "*";
  }
  if (fullWeek) fields[fields.length - 1] = "*";
  return CronExpressionParser.parse(fields.join(" "), options);
}

function parseLists(expression: string, options?: CronExpressionOptions) {
  try {
    return CronExpressionParser.parse(expression, options);
  } catch (error) {
    // v4 accepted overlapping lists (e.g. 0-30/5,30). Retry only this case
    // after the parser has checked its length and field expansion limits.
    if (!(error instanceof Error) || !error.message.includes("duplicate values found")) throw error;
    const fields = expression.trim().split(/\s+/);
    const merged = fields.map((field, index) => {
      if (!field.includes(",")) return field;
      const position = units.length - fields.length + index;
      const unit = units[position]!;
      const values = new Set<number | string>();
      for (const term of field.split(",")) {
        const single = units.map((_, i) => (i === position ? term : "*")).join(" ");
        for (const value of CronExpressionParser.parse(single).fields[unit].values) {
          values.add(unit === "dayOfWeek" && value === 7 ? 0 : value);
        }
      }
      return [...values].join(",");
    });
    return CronExpressionParser.parse(merged.join(" "), options);
  }
}
