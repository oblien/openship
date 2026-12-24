import type { WorkerPlan, WorkerResource } from "@repo/contracts";
import type { WorkerStorageBinding, WorkerStorageKind } from "@repo/core";
import { eventIdentity, validEventApproval, type WorkerEventApproval } from "@repo/core";

export function isStorage(
  row: WorkerResource,
): row is WorkerResource & { kind: WorkerStorageKind; binding: string } {
  return !!row.binding && (row.kind === "D1" || row.kind === "KV" || row.kind === "R2");
}

export function selection(row: WorkerResource, storage: WorkerStorageBinding[]) {
  return storage.find(
    (item) =>
      item.binding === row.binding &&
      item.kind === row.kind &&
      row.id === item.sourceId &&
      row.name === item.sourceName &&
      (row.kind !== "R2" || !!item.createdAt),
  );
}

// The UI is advisory. The isolated builder validates the actual checked-out
// configuration again, including deployments initiated outside the dashboard.
export function workerReview(
  plan?: WorkerPlan,
  environment = "",
  storage: WorkerStorageBinding[] = [],
  events?: WorkerEventApproval,
) {
  const selected = plan?.environments.find((item) => item.environment === environment);
  const requiresConfig = Boolean(environment || storage.length || events);
  const error: WorkerPlan["error"] | "missing" | "missingConfig" =
    plan?.error ??
    (!plan && requiresConfig ? "missingConfig" : plan && !selected ? "missing" : undefined);
  const resources = selected?.resources ?? [];
  const incompatible = Boolean(
    error ||
    selected?.unsupported.length ||
    selected?.invalid.length ||
    selected?.conflicts.length ||
    resources.some((row) => !isStorage(row) && (row.kind === "Service" || !selected?.events)),
  );
  const bindings = resources.filter(isStorage);
  const eventsPending =
    eventIdentity(selected?.events) !== eventIdentity(events?.config) ||
    !!(events && !validEventApproval(events));
  const blocked =
    incompatible ||
    eventsPending ||
    bindings.length !== storage.length ||
    bindings.some((row) => !selection(row, storage));
  return { selected, error, blocked, incompatible, eventsPending };
}
