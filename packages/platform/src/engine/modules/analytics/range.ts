import { ValidationError } from "@repo/contracts";

const DAY_MS = 86_400_000;

export function checkedRange(input: { from?: string; to?: string }, days = 1) {
  const to = input.to === undefined ? Date.now() : Date.parse(input.to);
  const from = input.from === undefined ? to - days * DAY_MS : Date.parse(input.from);
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new ValidationError("Expected valid dates for the analytics range");
  if (to < from) throw new ValidationError("Range end must not precede its start");
  if (to - from > 366 * DAY_MS) throw new ValidationError("Analytics ranges cannot exceed 366 days");
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}
