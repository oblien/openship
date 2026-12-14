import { Value } from "@sinclair/typebox/value";
import { WorkerEventApprovalSchema } from "@repo/contracts";
import { ValidationError, validEventApproval, type WorkerEvents } from "@repo/core";

// Cloudflare uses Sunday=1 and supports last/nearest weekdays. A Unix cron
// parser accepts other schedules that only fail after the script is live.
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const weekdays = "SUN MON TUE WED THU FRI SAT".split(" ");

function validField(field: string, index: number) {
  const min = index < 2 ? 0 : 1;
  const max = [59, 23, 31, 12, 7][index];
  const names = index === 3 ? months : index === 4 ? weekdays : [];
  const value = (token: string) => {
    const named = names.indexOf(token);
    if (named >= 0) return named + 1;
    if (!/^\d{1,2}$/.test(token)) return NaN;
    const n = Number(token);
    return n >= min && n <= max ? n : NaN;
  };
  if (index === 2) {
    if (field === "L" || field === "LW") return true;
    if (field.endsWith("W")) return Number.isFinite(value(field.slice(0, -1)));
  }
  if (index === 4) {
    const special = /^([A-Z]{3}|\d{1,2})(?:L|#[1-5])$/.exec(field);
    if (special) return Number.isFinite(value(special[1]));
  }
  return field.split(",").every((part) => {
    const [range, step, extra] = part.split("/");
    if (
      extra !== undefined ||
      (step !== undefined && (!/^\d{1,2}$/.test(step) || Number(step) < 1 || Number(step) > max))
    )
      return false;
    if (range === "*") return true;
    const [first, last = first, rest] = range.split("-");
    return rest === undefined && value(first) <= value(last);
  });
}

export function validWorkerSchedules(config: WorkerEvents) {
  return (config.triggers?.crons ?? []).every((cron) => {
    const fields = cron.toUpperCase().split(" ");
    return fields.length === 5 && fields.every(validField);
  });
}

// Persisted snapshots can bypass the current HTTP request schema during recovery.
export function assertWorkerEventApproval(events: unknown) {
  if (
    !Value.Check(WorkerEventApprovalSchema, events) ||
    !validEventApproval(events) ||
    !validWorkerSchedules(events.config)
  )
    throw new ValidationError("Review the Worker event bindings and approve each queue.");
}
