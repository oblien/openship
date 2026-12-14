import {
  WORKER_VARIABLE_NAME,
  isMaskedValue,
  eventIdentity,
  managedDestination,
  sameManagedDestination,
  type CloudflareReleaseDestination,
} from "@repo/core";
import type { DeploymentConfig } from "./types";

// Reuse only explicit build inputs available to the editor. Never send a
// runtime-only value, a mask or the blank placeholder for a saved secret.
export function workerBuildEnv(config: DeploymentConfig) {
  const protectedNames =
    (config.workerBaseline ?? config.cloudflareRelease)?.linkedWorker?.secrets ?? [];
  return Object.fromEntries(
    (config.envVars ?? []).flatMap((row) =>
      WORKER_VARIABLE_NAME.test(row.key.trim()) &&
      !protectedNames.includes(row.key.trim()) &&
      row.phase !== "runtime" &&
      !row.preserveValue &&
      !isMaskedValue(row.value)
        ? [[row.key.trim(), row.value]]
        : [],
    ),
  ) as Record<string, string>;
}

export function workerInputKey(config: DeploymentConfig) {
  const { installCommand, buildCommand, hasBuild, rootDirectory } = config.options;
  return JSON.stringify([
    config.projectId,
    config.gitProvider,
    config.owner,
    config.repo,
    config.branch,
    config.cloudflareRelease?.credentialId,
    config.cloudflareRelease?.wranglerEnv,
    rootDirectory,
    installCommand,
    hasBuild,
    buildCommand,
    config.workerEnvRevision,
  ]);
}

export function staleWorkerPreview(config: DeploymentConfig) {
  return (
    config.workerPlan?.file === "cloudflare.config.ts" &&
    (!config.workerPlan.environments.length || config.workerPreviewKey !== workerInputKey(config))
  );
}

// A link authorizes the reviewed source and resource selections. Keep the
// selected script visible but require another comparison if they change.
export function invalidateWorkerLink(prev: DeploymentConfig, next: DeploymentConfig) {
  // Keep actual values out of approval keys and saved preview metadata.
  if (
    next.framework === "cloudflare-worker" &&
    prev.envVars !== next.envVars &&
    JSON.stringify(
      prev.envVars?.map((row) => [row.key, row.phase, row.value, row.preserveValue]),
    ) !==
      JSON.stringify(next.envVars?.map((row) => [row.key, row.phase, row.value, row.preserveValue]))
  ) {
    next = {
      ...next,
      workerEnvRevision: (prev.workerEnvRevision ?? 0) + 1,
      workerApproval: undefined,
      workerPreviewKey: undefined,
    };
  }
  const release = next.cloudflareRelease;
  const link = release?.linkedWorker;
  // A saved draft owns the script name, but its first replacement still needs review.
  const unpublishedLink = next.workerDraft?.linkedWorker && !next.workerActiveId;
  if (
    (next.projectId && !unpublishedLink) ||
    !release ||
    !link?.fingerprint ||
    link.fingerprint !== prev.cloudflareRelease?.linkedWorker?.fingerprint
  )
    return next;
  if (
    workerInputKey(prev) === workerInputKey(next) &&
    JSON.stringify([prev.cloudflareRelease?.storage, prev.cloudflareRelease?.events]) ===
      JSON.stringify([release.storage, release.events])
  )
    return next;
  return {
    ...next,
    cloudflareRelease: { ...release, linkedWorker: { ...link, version: "", fingerprint: "" } },
  };
}

export function workerSecretConflicts(config: DeploymentConfig) {
  const release = config.cloudflareRelease;
  const selected = config.workerPlan?.environments.find(
    (row) => row.environment === (release?.wranglerEnv ?? ""),
  );
  return ((config.workerBaseline ?? release)?.linkedWorker?.secrets ?? []).filter((name) => {
    const action = config.workerSecretActions?.find((row) => row.name === name)?.action;
    const vars = config.envVars?.filter((row) => row.key.trim() === name) ?? [];
    if (
      selected?.bindings?.some((row) => row.name === name) ||
      selected?.resources.some((row) => row.binding === name) ||
      release?.storage?.some((row) => row.binding === name) ||
      release?.events?.config.queues?.producers?.some((row) => row.binding === name) ||
      release?.events?.config.durable_objects?.bindings.some((row) => row.name === name)
    )
      return true;
    if (action === "manage")
      return (
        vars.length !== 1 ||
        vars[0].phase !== "runtime" ||
        (!vars[0].preserveValue && !vars[0].value)
      );
    return !!vars.length || (action === "remove" && !!selected?.requiredSecrets?.includes(name));
  });
}

export function workerDraftReview(
  config: DeploymentConfig,
  importedDraft?: CloudflareReleaseDestination,
) {
  const { cloudflareRelease } = config;
  if (config.framework !== "cloudflare-worker" || !cloudflareRelease) return;
  if (config.projectId && !config.workerActiveId && config.workerDraft?.linkedWorker) {
    if (
      cloudflareRelease.linkedWorker?.fingerprint &&
      !sameManagedDestination(
        managedDestination({ cloudflareRelease: config.workerDraft })!,
        managedDestination({ cloudflareRelease })!,
      )
    )
      return { expectedWorkerDraft: config.workerDraft };
    return;
  }
  if (!config.savedDraft && !importedDraft) return;
  const workerDraft = config.savedDraft ? config.workerDraft : importedDraft;
  if (cloudflareRelease.reviewRequired) return { expectDraft: true };
  if (
    workerDraft &&
    !sameManagedDestination(
      managedDestination({ cloudflareRelease: workerDraft })!,
      managedDestination({ cloudflareRelease })!,
    )
  )
    return { expectDraft: true, expectedWorkerDraft: workerDraft };
}

// Only send a change through deployment admission. The ordinary project update
// must continue to carry the persisted destination until the release is live.
export function pendingWorkerChange(config: DeploymentConfig) {
  const previous = config.workerBaseline;
  let next = config.cloudflareRelease;
  const secretActions = config.workerSecretActions
    ?.slice()
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const link = next?.linkedWorker;
  if (next && link && secretActions?.length) {
    const retained = link.secrets?.filter(
      (name) => !secretActions.some((row) => row.name === name),
    );
    next = { ...next, linkedWorker: { ...link, secrets: retained?.length ? retained : undefined } };
  }
  if (
    !config.projectId ||
    config.framework !== "cloudflare-worker" ||
    !previous ||
    !next ||
    sameManagedDestination(
      managedDestination({ cloudflareRelease: previous })!,
      managedDestination({ cloudflareRelease: next })!,
    )
  )
    return;
  const change = {
    previous,
    next,
    activeId: config.workerActiveId ?? "",
    ...(secretActions?.length && { secretActions }),
  };
  const key = JSON.stringify([workerInputKey(config), change]);
  return {
    change,
    key,
    approved:
      !!change.activeId && config.workerApproval === key && !workerSecretConflicts(config).length,
  };
}

function details(release: CloudflareReleaseDestination) {
  const rows = new Map<string, string>();
  if (release.wranglerEnv) rows.set("Environment", release.wranglerEnv);
  for (const row of release.storage ?? []) {
    const source = [row.sourceName, row.sourceId].filter(Boolean).join(" ");
    rows.set(
      row.kind + " · " + row.binding,
      [source, row.target, row.createdAt].filter(Boolean).join(" · "),
    );
  }
  for (const queue of release.events?.queues ?? [])
    rows.set("Queue · " + queue.source, queue.name + " · " + queue.id);
  const config = release.events?.config;
  for (const [name, value] of Object.entries(config ?? {})) {
    if (value !== undefined) rows.set(name, eventIdentity({ [name]: value }));
  }
  return rows;
}

export function workerChanges(
  previous: CloudflareReleaseDestination,
  next: CloudflareReleaseDestination,
) {
  const before = details(previous);
  const after = details(next);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((name) => before.get(name) !== after.get(name))
    .map((name) => ({ name, before: before.get(name), after: after.get(name) }));
}
