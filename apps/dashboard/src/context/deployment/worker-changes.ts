import { eventIdentity, managedDestination, sameManagedDestination, type CloudflareReleaseDestination } from "@repo/core";
import type { DeploymentConfig } from "./types";

export function workerInputKey(config: DeploymentConfig) {
  const { installCommand, buildCommand, hasBuild, rootDirectory } = config.options;
  return JSON.stringify([config.projectId, config.gitProvider, config.owner, config.repo, config.branch,
    config.cloudflareRelease?.credentialId, config.cloudflareRelease?.wranglerEnv,
    rootDirectory, installCommand, hasBuild, buildCommand]);
}

export function staleWorkerPreview(config: DeploymentConfig) {
  return config.workerPlan?.file === "cloudflare.config.ts" &&
    (!config.workerPlan.environments.length || config.workerPreviewKey !== workerInputKey(config));
}

// A link authorizes the reviewed source and resource selections. Keep the
// selected script visible but require another comparison if they change.
export function invalidateWorkerLink(prev: DeploymentConfig, next: DeploymentConfig) {
  const release = next.cloudflareRelease;
  const link = release?.linkedWorker;
  if (next.projectId || !release || !link?.fingerprint || link.fingerprint !== prev.cloudflareRelease?.linkedWorker?.fingerprint)
    return next;
  if (workerInputKey(prev) === workerInputKey(next) &&
      JSON.stringify([prev.cloudflareRelease?.storage, prev.cloudflareRelease?.events]) ===
      JSON.stringify([release.storage, release.events])) return next;
  return { ...next, cloudflareRelease: { ...release, linkedWorker: { name: link.name, version: "", fingerprint: "" } } };
}

// Only send a change through deployment admission. The ordinary project update
// must continue to carry the persisted destination until the release is live.
export function pendingWorkerChange(config: DeploymentConfig) {
  const previous = config.workerBaseline;
  const next = config.cloudflareRelease;
  if (!config.projectId || config.framework !== "cloudflare-worker" || !previous || !next ||
      sameManagedDestination(managedDestination({ cloudflareRelease: previous })!, managedDestination({ cloudflareRelease: next })!))
    return;
  const change = { previous, next, activeId: config.workerActiveId ?? "" };
  const key = JSON.stringify([workerInputKey(config), change]);
  return { change, key, approved: !!change.activeId && config.workerApproval === key };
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
