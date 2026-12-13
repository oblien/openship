import { createHash } from "node:crypto";
import {
  AppError,
  EMPTY_WORKER_SCHEDULE,
  eventIdentity,
  validEventApproval,
  type WorkerConsumer,
  type WorkerEventApproval,
} from "@repo/core";
import type { PublicationJournal } from "./publication";
import { CloudflareApiError, cloudflareFetch, cloudflareList } from "../../../cloudflare-api";
import type { WorkerTransport } from "./index";
import { workerStorage } from "./storage";

const prefix = "openship-events-";
export const eventMarker = (approval: WorkerEventApproval) =>
  prefix + createHash("sha256").update(eventIdentity(approval)).digest("hex").slice(0, 32);

const conflict = (message: string) => new AppError(message, 409, "WORKER_EVENT_CONFLICT");

export async function readSchedules(token: string, path: string) {
  const result = await cloudflareFetch<{ schedules: { cron: string }[] }>(token, path);
  if (!Array.isArray(result?.schedules)) throw conflict("Could not inspect Worker schedules.");
  return result.schedules;
}

export async function assertNoWorkerSchedules(token: string, script: string) {
  if ((await readSchedules(token, script + "/schedules")).length)
    throw conflict("The Worker has unapproved schedules. Review its cron triggers in Cloudflare.");
}

export async function assertWorkerPausable(token: string, script: string, tags: string[]) {
  if (tags.some(isConsumerTag))
    throw conflict("Finish queue consumer setup before pausing the Worker.");
  const markers = tags.filter((tag) => tag.startsWith(prefix));
  if (
    !markers.length ||
    (markers.length === 1 && markers[0] === eventMarker(EMPTY_WORKER_SCHEDULE))
  )
    return assertNoWorkerSchedules(token, script);
  throw conflict("A temporary HTTP-only Worker cannot replace an event-driven Worker.");
}

export interface Consumer {
  consumer_id: string;
  type: string;
  script_name?: string;
  settings?: Record<string, number>;
  dead_letter_queue?: string;
}
export const settings = (row: WorkerConsumer) =>
  Object.fromEntries(
    Object.entries({
      batch_size: row.max_batch_size,
      max_wait_time_ms:
        row.max_batch_timeout === undefined ? undefined : row.max_batch_timeout * 1000,
      max_concurrency: row.max_concurrency,
      max_retries: row.max_retries,
      retry_delay: row.retry_delay,
    }).filter(([, value]) => value !== undefined),
  );

// The queue ID alone does not identify the subscription. Keep the proof on the
// Worker alongside domain ownership, independent of local deployment retention.
export const consumerPrefix = (queueId: string) =>
  "openship-consumer-" + createHash("sha256").update(queueId).digest("hex").slice(0, 16) + "-";

// Reserve the final tag count on upload, before attaching any consumer.
// A reservation never proves ownership, even after a lost POST response.
export const isConsumerTag = (tag: string) =>
  tag.startsWith("openship-consumer-") || /^openship-pending-[a-f0-9]{32}$/i.test(tag);
export const consumerReservation = (queueId: string) => "openship-pending-" + queueId;

export function consumerReceipt(queueId: string, row: Consumer) {
  const settings = Object.entries(row.settings ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const identity = JSON.stringify([queueId, row.consumer_id, row.script_name, settings]);
  return consumerPrefix(queueId) + createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

// Compare the actual tags, including the revision and remote consumer proofs.
// A local receipt can supplement the initial plan but cannot mask later edits.
export async function assertWorkerUnchanged(api: WorkerTransport, id: string, expected: string[]) {
  const current = await api.inspect(id);
  if (
    !current ||
    current.length !== expected.length ||
    !expected.every((tag) => current.includes(tag))
  )
    throw conflict("The Worker changed. Review its ownership before retrying.");
}

// A missing consumer endpoint can also mean insufficient access. Treat
// it as retired only if a successful account inventory excludes the ID.
export async function retiringConsumers(api: WorkerTransport, queue: string) {
  try {
    return await cloudflareList<Consumer>(
      api.token,
      "/accounts/" + api.account + "/queues/" + queue + "/consumers",
    );
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || error.providerStatus !== 404) throw error;
    const inventory = await workerStorage(api.account, api.token).manage({
      action: "list",
      kind: "Queue",
    });
    if (inventory.some((item) => item.id === queue)) throw error;
    return [];
  }
}

/** A revision owns one approved event configuration. Tag it atomically with
 * the uploaded revision so crash recovery can safely finish trigger setup. */
export function workerEvents(
  api: WorkerTransport,
  id: string,
  tags: string[] | null,
  approval?: WorkerEventApproval,
  saveTags?: (id: string, tags: string[]) => Promise<void>,
  journal?: PublicationJournal,
) {
  const previous = tags?.find((t) => t.startsWith(prefix));
  // A transition to no events keeps the explicit empty schedule proof.
  if (!approval && previous === eventMarker(EMPTY_WORKER_SCHEDULE))
    approval = EMPTY_WORKER_SCHEDULE;
  if (!approval) {
    if (previous)
      throw conflict("The Worker has event bindings outside the current project configuration.");
    return;
  }
  if (!validEventApproval(approval))
    throw conflict("Review the Worker event declarations and selected queues.");
  const marker = eventMarker(approval);
  if (tags && previous !== marker) throw conflict("The Worker's event configuration has changed.");
  const { token, account } = api;
  const script = api.name(id);
  const { config, queues } = approval;
  const target = (source: string) => queues.find((q) => q.source === source)!;
  const consumers = config.queues?.consumers ?? [];
  const schedules = config.triggers?.crons;
  const schedulePath = api.script(id) + "/schedules";
  const consumerPath = (source: string) =>
    "/accounts/" + account + "/queues/" + target(source).id + "/consumers";

  async function checkTargets(retiring?: Set<string>) {
    const missing = new Set<string>();
    if (!queues.length) return missing;
    const available = await workerStorage(account, token).manage({ action: "list", kind: "Queue" });
    for (const queue of queues) {
      const found = available.find((item) => item.id === queue.id);
      if (!found && retiring?.has(queue.id)) missing.add(queue.id);
      else if (found?.name !== queue.name)
        throw conflict(
          "A selected queue was renamed, replaced or removed. Check the Cloudflare account.",
        );
    }
    return missing;
  }

  async function consumer(
    row: WorkerConsumer,
    ownership: string[] | null,
    mode: "read" | "creating" | "removing" = "read",
  ) {
    const found =
      mode === "removing"
        ? await retiringConsumers(api, target(row.queue).id)
        : await cloudflareList<Consumer>(token, consumerPath(row.queue));
    if (!found.length) return;
    const current = found[0];
    if (
      found.length !== 1 ||
      current.type !== "worker" ||
      current.script_name !== script ||
      !current.consumer_id ||
      current.dead_letter_queue ||
      Object.entries(settings(row)).some(([key, value]) => current.settings?.[key] !== value)
    )
      throw conflict(
        "A queue consumer already exists or has different settings. No consumer was replaced.",
      );
    const queue = target(row.queue).id;
    const pending = journal?.consumer(queue);
    const proof = consumerReceipt(queue, current);
    const owned = pending
      ? pending.id === current.consumer_id && pending.proof === proof
      : ownership?.includes(proof);
    if (mode !== "creating" && !owned)
      throw conflict(
        "A queue consumer already exists without matching ownership and settings. Review the consumer in Cloudflare before retrying.",
      );
    return current;
  }

  async function scheduled() {
    const current = await readSchedules(token, schedulePath);
    if (!current.length) return false;
    if (
      JSON.stringify(current.map((s) => s.cron).sort()) !==
      JSON.stringify([...(schedules ?? [])].sort())
    )
      throw conflict(
        "Cloudflare schedules differ from the approved configuration. No schedules were replaced.",
      );
    return true;
  }

  async function preflight(ownership = tags, retiring?: Set<string>) {
    await checkTargets();
    for (const row of consumers) {
      if (!retiring?.has(target(row.queue).id)) await consumer(row, ownership);
    }
    if (!retiring && ownership && (schedules || consumers.length)) await scheduled();
  }

  async function currentTags(revision: string) {
    const current = await api.inspect(id);
    if (!current?.includes(marker) || !current.includes(revision))
      throw conflict("The Worker changed before event setup.");
    return current;
  }

  async function verifyConsumers(revision: string, missing?: Set<string>) {
    const current = await currentTags(revision);
    for (const row of consumers) {
      if (missing?.has(target(row.queue).id)) continue;
      const attached = await consumer(row, current);
      if (!attached || !current.includes(consumerReceipt(target(row.queue).id, attached)))
        throw conflict(
          "The approved queue consumer or its ownership tag is missing. Review it before redeploying.",
        );
    }
  }

  async function verify(revision: string, retiring?: Set<string>) {
    const missing = await checkTargets(retiring);
    await verifyConsumers(revision, missing);
    if ((schedules || consumers.length) && !(await scheduled()) && schedules?.length)
      throw conflict("The approved Worker schedules are missing. Review them before redeploying.");
  }

  async function reconcile(
    revision: string,
    confirmServing: () => Promise<unknown>,
    progress?: (message: string) => void,
    replaceSchedules?: () => Promise<void>,
  ) {
    // Upload can outlast a queue rename or a schedule edit. Even on first
    // publish the script now exists, so check schedules with fresh ownership.
    let current = await currentTags(revision);
    await preflight(current, replaceSchedules ? new Set() : undefined);

    // Script tags can survive a rollback. Check traffic as well as ownership
    // immediately before each write, outside the lost-reply handlers.
    async function beforeWrite() {
      const latest = await currentTags(revision);
      await confirmServing();
      return latest;
    }

    for (const row of consumers) {
      const queueId = target(row.queue).id;
      let attached = await consumer(row, current);
      if (attached && current.includes(consumerReceipt(queueId, attached))) continue;
      if (!saveTags) throw conflict("Cannot record queue consumer ownership.");
      if (!attached) {
        if (journal?.consumer(queueId))
          throw conflict(
            "The previously confirmed queue consumer is missing. Review the queue before retrying.",
          );
        progress?.("Attaching queue consumer for " + row.queue);
        await beforeWrite();
        const created = await cloudflareFetch<Consumer>(token, consumerPath(row.queue), {
          method: "POST",
          body: JSON.stringify({ type: "worker", script_name: script, settings: settings(row) }),
        });
        if (!created?.consumer_id || created.script_name !== script || created.type !== "worker")
          throw conflict("Cloudflare did not confirm the created queue consumer.");
        // Save the POST response before the first follow-up read. No response
        // means no proof, even when a matching script is subsequently visible.
        const proof = consumerReceipt(queueId, created);
        await journal?.created(queueId, { id: created.consumer_id, proof });
        attached = await consumer(row, null, "creating");
        if (!attached || consumerReceipt(queueId, attached) !== proof)
          throw conflict("The queue consumer changed before ownership could be confirmed.");
      }
      const proof = consumerReceipt(queueId, attached);
      const latest = await beforeWrite();
      try {
        const keep = latest.filter(
          (tag) => tag !== consumerReservation(queueId) && !tag.startsWith(consumerPrefix(queueId)),
        );
        await saveTags(id, [...keep, proof]);
      } catch (error) {
        if (!(await currentTags(revision)).includes(proof)) throw error;
      }
      current = await currentTags(revision);
      if (!current.includes(proof)) throw conflict("Could not confirm queue consumer ownership.");
    }
    if (replaceSchedules) {
      await verifyConsumers(revision);
      await replaceSchedules();
      return;
    }
    if (schedules?.length) progress?.("Registering Worker schedules");
    if (schedules?.length && !(await scheduled())) {
      // Tag confirmation alone does not prove the consumer is still attached.
      if (consumers.length) await verifyConsumers(revision);
      await beforeWrite();
      try {
        await cloudflareFetch(token, schedulePath, {
          method: "PUT",
          body: JSON.stringify(schedules.map((cron) => ({ cron }))),
        });
      } catch (error) {
        if (!(await scheduled())) throw error;
      }
      if (!(await scheduled()))
        throw conflict("Cloudflare did not confirm the scheduled triggers.");
    }
  }

  const forRemoval = (row: WorkerConsumer) => consumer(row, tags, "removing");

  async function checkRemoval() {
    if (config.durable_objects || config.exports || config.migrations)
      throw conflict(
        "This Worker owns Durable Object state. Transfer or remove the Worker in Cloudflare before deleting the project.",
      );
    await scheduled();
    const plan = [];
    for (const row of consumers) {
      const attached = await forRemoval(row);
      if (attached) plan.push({ row, id: attached.consumer_id });
    }
    return plan;
  }

  async function detach(remoteTags = tags) {
    const plan = await checkRemoval();
    const guard = async () => {
      if (!remoteTags?.some((tag) => tag.startsWith("openship-rev-")))
        throw conflict("Cannot confirm the Worker revision before removing triggers.");
      await assertWorkerUnchanged(api, id, remoteTags);
    };
    // Stop owned producers first. Never detach a consumer while its cron
    // could keep producing work if a later Worker DELETE fails.
    if (consumers.length && schedules?.length && (await scheduled())) {
      await guard();
      try {
        await cloudflareFetch(token, schedulePath, { method: "PUT", body: "[]" });
      } catch (error) {
        if (await scheduled()) throw error;
      }
      if (await scheduled())
        throw conflict("Cloudflare did not confirm the schedules stopped. Retry project removal.");
    }
    for (const item of plan) {
      const current = await forRemoval(item.row);
      if (!current) continue; // A prior attempt already completed this step.
      if (current.consumer_id !== item.id) throw conflict("Queue consumer changed during cleanup.");
      await guard();
      await cloudflareFetch(
        token,
        consumerPath(item.row.queue) + "/" + encodeURIComponent(item.id),
        { method: "DELETE" },
      );
    }
  }

  const steps = config.migrations;
  return {
    marker,
    preflight,
    reconcile,
    verify,
    checkRemoval,
    detach,
    reservations: consumers.flatMap((row) => {
      const queueId = target(row.queue).id;
      if (
        tags?.some(
          (tag) => tag.startsWith(consumerPrefix(queueId)) || tag === consumerReservation(queueId),
        )
      )
        return [];
      return [consumerReservation(queueId)];
    }),
    bindings: [
      ...(config.queues?.producers ?? []).map((row) => ({
        type: "queue",
        name: row.binding,
        queue_name: target(row.queue).name,
      })),
      ...(config.durable_objects?.bindings ?? []).map((row) => ({
        type: "durable_object_namespace",
        name: row.name,
        class_name: row.class_name,
      })),
    ],
    metadata: {
      exports: config.exports,
      // Creation-only migrations are atomic with the initial script PUT.
      migrations:
        !tags && steps
          ? {
              new_tag: steps[steps.length - 1].tag,
              steps: steps.map(({ new_classes, new_sqlite_classes }) => ({
                new_classes,
                new_sqlite_classes,
              })),
            }
          : undefined,
    },
  };
}
