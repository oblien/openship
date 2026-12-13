import { eventIdentity, managedDestination, sameManagedDestination, type CloudflareReleaseDestination } from "@repo/core";
import type { DeploymentConfig } from "./types";

// Only send a change through deployment admission. The ordinary project update
// must continue to carry the persisted destination until the release is live.
export function pendingWorkerChange(config: DeploymentConfig) {
  const previous = config.workerBaseline;
  const next = config.cloudflareRelease;
  if (!config.projectId || config.framework !== "cloudflare-worker" || !previous || !next ||
      sameManagedDestination(managedDestination({ cloudflareRelease: previous })!, managedDestination({ cloudflareRelease: next })!))
    return;
  const change = { previous, next };
  const key = JSON.stringify([config.projectId, config.owner, config.repo, config.branch, config.options.rootDirectory, change]);
  return { change, key, approved: config.workerApproval === key };
}

function details(release: CloudflareReleaseDestination) {
  const rows = new Map<string, string>();
  if (release.wranglerEnv) rows.set("Environment", release.wranglerEnv);
  for (const row of release.storage ?? []) {
    const source = [row.sourceName, row.sourceId].filter(Boolean).join(" ");
    rows.set(row.kind + " · " + row.binding, [source, row.target, row.createdAt].filter(Boolean).join(" · "));
  }
  for (const queue of release.events?.queues ?? [])
    rows.set("Queue · " + queue.source, queue.name + " · " + queue.id);
  const config = release.events?.config;
  for (const [name, value] of Object.entries(config ?? {})) {
    if (value !== undefined) rows.set(name, eventIdentity({ [name]: value }));
  }
  return rows;
}

export function workerChanges(previous: CloudflareReleaseDestination, next: CloudflareReleaseDestination) {
  const before = details(previous);
  const after = details(next);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter(name => before.get(name) !== after.get(name))
    .map(name => ({ name, before: before.get(name), after: after.get(name) }));
}
