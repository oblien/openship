import {
  AppError,
  cloudflareFrameworkIssue,
  eventIdentity,
  managedDestination,
  sameManagedDestination,
  validateWorkerStorage,
  type CloudflareReleaseDestination,
  type WorkerChange,
} from "@repo/core";
import { CloudflareReleaseDestinationSchema } from "@repo/contracts";
import { Value } from "@sinclair/typebox/value";
import { assertWorkerEventApproval } from "./approval";

const conflict = (message: string) => new AppError(message, 409, "WORKER_CHANGE_CONFLICT");

export function assertWorkerChange(
  current: CloudflareReleaseDestination | null | undefined,
  change: Pick<WorkerChange, "previous" | "next" | "secretActions">,
  repairing = false,
) {
  const { previous, next } = change;
  if (
    !current ||
    !Value.Check(CloudflareReleaseDestinationSchema, previous) ||
    !Value.Check(CloudflareReleaseDestinationSchema, next)
  )
    throw conflict("Review the current and proposed Worker configuration.");
  const dest = (cloudflareRelease: CloudflareReleaseDestination) =>
    managedDestination({ cloudflareRelease })!;
  const expected = repairing ? next : previous;
  if (
    !sameManagedDestination(dest(current), dest(expected)) ||
    expected.entrypoint !== current.entrypoint
  )
    throw conflict("Worker settings have changed. Refresh and review the deployment again.");
  const link = previous.linkedWorker;
  const actions = change.secretActions ?? [];
  const released = new Set(actions.map((row) => row.name));
  if (
    released.size !== actions.length ||
    actions.some(
      (row) => !link?.secrets?.includes(row.name) || !["manage", "remove"].includes(row.action),
    )
  )
    throw conflict("Only inherited secrets can be transferred or removed, once per name.");
  const remaining = link?.secrets?.filter((name) => !released.has(name));
  const allowed = {
    ...previous,
    events: next.events,
    storage: next.storage,
    wranglerEnv: next.wranglerEnv,
    linkedWorker:
      actions.length && link
        ? { ...link, secrets: remaining?.length ? remaining : undefined }
        : link,
  };
  if (
    cloudflareFrameworkIssue(next, "cloudflare-worker", "web") ||
    !sameManagedDestination(dest(allowed), dest(next))
  )
    throw conflict("A Worker change cannot move accounts or replace the linked script.");
  const classes = (release: CloudflareReleaseDestination) => {
    const { exports, migrations, durable_objects } = release.events?.config ?? {};
    return eventIdentity({ exports, migrations, durable_objects });
  };
  if (classes(previous) !== classes(next))
    throw conflict("Changing Durable Object classes requires a separate migration.");
  if (previous.events) assertWorkerEventApproval(previous.events);
  if (next.events) assertWorkerEventApproval(next.events);
  validateWorkerStorage(next.storage ?? []);
}
