import { createHash } from "node:crypto";
import {
  AppError,
  mapConcurrent,
  type CloudflareReleaseDestination,
  type WorkerEventApproval,
  type WorkerChange,
} from "@repo/core";
import type { ExistingWorkerReview } from "@repo/contracts";
import { cloudflareFetch, cloudflareList } from "../../../cloudflare-api";
import { workerReaders, managedScript, type WorkerBinding as Binding } from "./scripts";
import { currentDeployment } from "./delivery";

export type WorkerLink = NonNullable<CloudflareReleaseDestination["linkedWorker"]>;
type Queue = {
  queue_name: string;
  consumers?: { type: string; script_name?: string }[];
  consumers_total_count?: number;
};
const conflict = (message: string) => new AppError(message, 409, "WORKER_LINK_CONFLICT");
const incomplete = () => conflict("Could not verify the complete Worker configuration.");

export function checkScriptName(name: string) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) || name.startsWith("os-"))
    throw conflict("Select a valid Worker name outside the reserved os- prefix.");
}

// Zone routes can direct production traffic to a Worker independently of
// its custom domains. Inspect every visible zone in this account, failing
// closed if a route list is unavailable.
async function workerRoutes(account: string, token: string, name: string) {
  const zones = await cloudflareList<{ id: string; account?: { id: string } }>(
    token,
    "/zones?account.id=" + encodeURIComponent(account),
    50,
  );
  const groups = await mapConcurrent(zones, 4, async (zone) => {
    const result: { id: string; pattern: string }[] = [];
    if (zone.account?.id !== account || !zone.id) throw incomplete();
    const routes = await cloudflareFetch<{ id: string; pattern: string; script?: string }[]>(
      token,
      "/zones/" + encodeURIComponent(zone.id) + "/workers/routes",
    );
    if (!Array.isArray(routes)) throw incomplete();
    for (const route of routes) {
      if (route.script !== name) continue;
      if (!route.id || !route.pattern) throw incomplete();
      result.push({ id: route.id, pattern: route.pattern });
    }
    return result;
  });
  return groups.flat();
}

// Only this projection leaves the server. In particular, neither secret values
// nor plaintext environment values are returned, logged or persisted.
export async function readExistingWorker(account: string, token: string, name: string) {
  checkScriptName(name);
  const base = "/accounts/" + account;
  const worker = workerReaders(token, base, name);
  const { path } = worker;
  const [settings, deployment, routes, aliases, triggers, queues, namespaces, patterns, workflows] =
    await Promise.all([
      worker.settings(),
      currentDeployment(token, path),
      worker.subdomain(),
      worker.domains(),
      cloudflareFetch<{ schedules: { cron: string }[] }>(token, path + "/schedules"),
      cloudflareList<Queue>(token, base + "/queues"),
      cloudflareList<{ script?: string }>(token, base + "/workers/durable_objects/namespaces", 50),
      workerRoutes(account, token, name),
      cloudflareList<{ script_name: string }>(token, base + "/workflows", 50),
    ]);
  const tags = settings.tags ?? [];
  if (
    !Array.isArray(tags) ||
    tags.some((tag) => typeof tag !== "string") ||
    !Array.isArray(settings.bindings) ||
    !Array.isArray(triggers.schedules) ||
    typeof routes.enabled !== "boolean" ||
    typeof routes.previews_enabled !== "boolean"
  )
    throw incomplete();
  const blocked = new Set<string>();
  if (managedScript(tags)) blocked.add("OpenShip");
  const { current, restore } = deployment;
  const [route] = current.versions;
  if (current.versions.length !== 1 || route.percentage !== 100 || restore)
    blocked.add("deployment");
  if (!route?.version_id) throw incomplete();
  if (workflows.some((flow) => !flow.script_name)) throw incomplete();
  if (workflows.some((flow) => flow.script_name === name)) blocked.add("Workflows");
  if (settings.migration_tag || namespaces.some((ns) => ns.script === name))
    blocked.add("Durable Objects");
  if (settings.tail_consumers?.length) blocked.add("tail_consumers");
  if (settings.limits) blocked.add("limits");
  if (settings.logpush) blocked.add("logpush");
  if (settings.placement?.mode && settings.placement.mode !== "off") blocked.add("placement");
  const schedules = triggers.schedules.map((row) => row.cron).sort();
  const consumers = queues
    .filter((queue) => {
      const rows = queue.consumers ?? [];
      if (
        !Array.isArray(rows) ||
        (queue.consumers_total_count ?? rows.length) !== rows.length ||
        (!queue.consumers && queue.consumers_total_count !== 0) ||
        rows.some((row) => row.type === "worker" && !row.script_name)
      )
        throw incomplete();
      return rows.some((row) => row.script_name === name);
    })
    .map((q) => q.queue_name)
    .sort();
  if (schedules.length) blocked.add("Cron Triggers");
  if (consumers.length) blocked.add("Queues");
  const bindings = settings.bindings
    .map((row) => {
      const { name, type } = row;
      if (!name || !type) throw incomplete();
      if (type === "secret_text" || type === "plain_text" || type === "json" || type === "assets")
        return { name, type };
      if (type === "queue") {
        // Existing producers cannot be adopted. After linking, only the
        // exact producer targets on the active approval may remain.
        blocked.add(type);
        return { name, type, target: row.queue_name };
      }
      const target =
        type === "kv_namespace"
          ? row.namespace_id
          : type === "d1"
            ? row.id
            : type === "r2_bucket" && !row.jurisdiction
              ? row.bucket_name
              : undefined;
      if (!target) blocked.add(type);
      return { name, type, target };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const domains = aliases.filter((row) => row.service === name);
  const customDomains = domains
    .map((row) => ({
      hostname: row.hostname,
      enabled: row.enabled,
      previews: row.previews_enabled,
    }))
    .sort((a, b) => a.hostname.localeCompare(b.hostname));
  const state = {
    name,
    customDomains,
    version: route.version_id,
    workersDev: routes.enabled,
    previews: routes.previews_enabled,
    domains: [...domains.map((a) => a.hostname), ...patterns.map((route) => route.pattern)].sort(),
    schedules,
    queues: consumers,
    bindings,
    blocked: [...blocked].sort(),
  };
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        account,
        current.id,
        state,
        tags.slice().sort(),
        domains.map((a) => JSON.stringify([a.id, a.hostname, a.zone_id, a.environment])).sort(),
        patterns.map((route) => JSON.stringify([route.id, route.pattern])).sort(),
      ]),
    )
    .digest("hex");
  const review: ExistingWorkerReview = { ...state, fingerprint };
  return { review, tags };
}

export function assertLink(review: ExistingWorkerReview, link: WorkerLink) {
  const inherited = review.bindings
    .filter((row) => row.type === "secret_text")
    .map((row) => row.name);
  if (JSON.stringify(inherited) !== JSON.stringify(link.secrets ?? []))
    throw conflict("Review the existing Worker's secret names.");
  if (
    review.blocked.length ||
    review.name !== link.name ||
    review.version !== link.version ||
    review.fingerprint !== link.fingerprint
  )
    throw conflict("The existing Worker changed or has unsupported settings. Review it again.");
}

export function checkLinkedEvents(
  review: ExistingWorkerReview,
  approved?: WorkerEventApproval,
  repairing?: Pick<CloudflareReleaseDestination, "events">,
) {
  const allowedQueues = new Set<string>();
  const schedules = new Set<string>();
  function include(events?: WorkerEventApproval) {
    schedules.add(JSON.stringify([...(events?.config.triggers?.crons ?? [])].sort()));
    for (const row of events?.config.queues?.consumers ?? []) {
      const queue = events?.queues.find((item) => item.source === row.queue);
      if (queue) allowedQueues.add(queue.name);
    }
  }
  include(approved);
  if (repairing) include(repairing.events);
  const producers = approved?.config.queues?.producers ?? [];
  const live = review.bindings.filter((row) => row.type === "queue");
  if (
    live.length !== producers.length ||
    producers.some((row) => {
      const target = approved?.queues.find((q) => q.source === row.queue);
      return (
        !target ||
        !live.some((binding) => binding.name === row.binding && binding.target === target.name)
      );
    })
  )
    throw conflict("The linked Worker's queue producers differ from the approved bindings.");
  if (
    review.blocked.some((key) => !["OpenShip", "Cron Triggers", "Queues", "queue"].includes(key)) ||
    review.queues.some((name) => !allowedQueues.has(name)) ||
    !schedules.has(JSON.stringify(review.schedules))
  )
    throw conflict(
      "The linked Worker has unexpected settings or triggers. Review them in Cloudflare.",
    );
}

export function checkLinkedUpload(
  body: FormData,
  review: ExistingWorkerReview,
  first: boolean,
  inherited: string[],
  actions: WorkerChange["secretActions"] = [],
) {
  const metadata = JSON.parse(String(body.get("metadata")));
  if (!metadata.main_module) throw conflict("A linked Worker requires a module entry point.");
  for (const { name, action } of actions) {
    if (first || inherited.includes(name))
      throw conflict("Review the inherited Worker secrets again.");
    const next = metadata.bindings.find((row: Binding) => row.name === name);
    if (action === "manage" && next?.type !== "secret_text")
      throw conflict("Set a runtime secret for " + name + " before transferring it to OpenShip.");
    if (action === "remove" && next)
      throw conflict("Remove " + name + " from the new Worker bindings before retiring it.");
  }
  for (const binding of review.bindings) {
    const next = metadata.bindings.find((row: Binding) => row.name === binding.name);
    if (binding.type === "secret_text") {
      if (inherited.includes(binding.name)) {
        if (next) throw conflict("An existing Worker secret conflicts with " + binding.name + ".");
        metadata.bindings.push({ type: "inherit", name: binding.name });
      }
      continue;
    }
    if (
      first &&
      (!next ||
        next.type !== binding.type ||
        binding.target !== (next.id ?? next.namespace_id ?? next.bucket_name))
    )
      throw conflict("Match the existing Worker binding " + binding.name + " before linking.");
  }
  if (
    inherited.some(
      (name) => !review.bindings.some((row) => row.name === name && row.type === "secret_text"),
    )
  )
    throw conflict("An inherited Worker secret is missing. Check the linked Worker.");
  body.set("metadata", JSON.stringify(metadata));
}
