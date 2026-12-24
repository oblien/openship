import {
  AppError,
  EMPTY_WORKER_SCHEDULE,
  type WorkerEventApproval,
  type WorkerChange,
} from "@repo/core";
import { cloudflareFetch, cloudflareList } from "../../../cloudflare-api";
import type { WorkerTransport } from "./index";
import type { PublicationJournal } from "./publication";
import {
  consumerPrefix,
  consumerReceipt,
  consumerReservation,
  eventMarker,
  readSchedules,
  settings,
  workerEvents,
  retiringConsumers,
  type Consumer,
} from "./events";

const conflict = (message: string) => new AppError(message, 409, "WORKER_EVENT_CONFLICT");
const sorted = (values: string[]) => JSON.stringify(values.slice().sort());
const subscriptions = (events?: WorkerEventApproval) =>
  (events?.config.queues?.consumers ?? []).map((row) => ({
    id: events!.queues.find((q) => q.source === row.queue)!.id,
    settings: JSON.stringify(settings(row)),
  }));

/** The upload switches the revision and event marker together. Keep old
 * consumer proofs on that upload until their precise IDs have been detached.
 * On recovery, accept only the old or the new schedule set. */
export function changedWorkerEvents(
  api: WorkerTransport,
  id: string,
  tags: string[],
  change: WorkerChange,
  recovering: boolean,
  save: (id: string, tags: string[]) => Promise<void>,
  journal: PublicationJournal,
) {
  const before = change.previous.events;
  const after = change.next.events ?? EMPTY_WORKER_SCHEDULE;
  const upcoming = subscriptions(after);
  const retired = subscriptions(before).filter(
    (old) => !upcoming.some((item) => item.id === old.id && item.settings === old.settings),
  );
  const oldCrons = sorted(before?.config.triggers?.crons ?? []);
  const crons = after.config.triggers?.crons ?? [];
  const newCrons = sorted(crons);
  const path = api.script(id) + "/schedules";
  const schedules = async () =>
    sorted((await readSchedules(api.token, path)).map((row) => row.cron));
  const marker = eventMarker(after);
  const uploadTags = tags.filter((tag) => !tag.startsWith("openship-events-")).concat(marker);
  const next = workerEvents(api, id, recovering ? tags : uploadTags, after, save, journal)!;

  async function preflight() {
    if (change.repair) {
      const live = await schedules();
      if (!tags.includes(marker) || (live !== oldCrons && live !== newCrons))
        throw conflict("The incomplete Worker no longer matches the approved transition.");
      await next.preflight(tags, new Set(retired.map((item) => item.id)));
      return;
    }
    const previous = workerEvents(api, id, tags, before);
    const retained = new Set(after.queues.map((queue) => queue.id));
    const retiring = before?.queues.filter((queue) => !retained.has(queue.id)) ?? [];
    await previous?.verify(change.revision, new Set(retiring.map((queue) => queue.id)));
    if ((await schedules()) !== oldCrons)
      throw conflict("The live schedule differs from the reviewed Worker.");
    await next.preflight(tags, new Set(retired.map((item) => item.id)));
  }

  async function reconcile(
    revision: string,
    confirm: () => Promise<unknown>,
    progress?: (message: string) => void,
  ) {
    const guard = async () => {
      const current = await api.inspect(id);
      if (!current?.includes(revision) || !current.includes(marker))
        throw conflict("Worker changed during event setup.");
      await confirm();
      return current;
    };
    const initial = await schedules();
    if (initial !== oldCrons && initial !== newCrons)
      throw conflict("An unreviewed schedule is active.");
    for (const queue of retired) {
      const url = "/accounts/" + api.account + "/queues/" + queue.id + "/consumers";
      const replace = upcoming.some((row) => row.id === queue.id);
      const read = () =>
        replace ? cloudflareList<Consumer>(api.token, url) : retiringConsumers(api, queue.id);
      const prefix = consumerPrefix(queue.id);
      const rows = await read();
      const current = await guard();
      const proof = current.find((tag) => tag.startsWith(prefix));
      // A completed replacement can be present after a process restart.
      if (replace && journal.consumer(queue.id)) continue;
      // A remote receipt proves ownership, not that this change created it.
      // In particular, omitting a setting must restore the provider default.
      if (rows.length) {
        const [row] = rows;
        if (
          rows.length !== 1 ||
          !row.consumer_id ||
          row.type !== "worker" ||
          row.script_name !== api.name(id) ||
          row.dead_letter_queue ||
          consumerReceipt(queue.id, row) !== proof
        )
          throw conflict("The queue subscription changed. No unverified consumer was removed.");
        progress?.("Detaching the approved queue consumer");
        try {
          await cloudflareFetch(api.token, url + "/" + encodeURIComponent(row.consumer_id), {
            method: "DELETE",
          });
        } catch (error) {
          if ((await read()).length) throw error;
        }
        if ((await read()).length) throw conflict("Cloudflare could not confirm consumer removal.");
      }
      if (proof) {
        const latest = await guard();
        if (!latest.includes(proof)) throw conflict("Queue ownership changed during removal.");
        const remaining = latest.filter((tag) => tag !== proof);
        if (replace) remaining.push(consumerReservation(queue.id));
        await save(id, remaining);
      }
    }
    await next.reconcile(revision, confirm, progress, async () => {
      if (oldCrons !== newCrons && (await schedules()) !== newCrons) {
        await guard();
        if ((await schedules()) !== oldCrons) throw conflict("An unreviewed schedule is active.");
        try {
          await cloudflareFetch(api.token, path, {
            method: "PUT",
            body: JSON.stringify(crons.map((cron) => ({ cron }))),
          });
        } catch (error) {
          if ((await schedules()) !== newCrons) throw error;
        }
      }
      if ((await schedules()) !== newCrons)
        throw conflict("Cloudflare could not confirm schedule changes.");
    });
  }

  async function verify(revision: string) {
    await next.verify(revision);
    if ((await schedules()) !== newCrons)
      throw conflict("Cloudflare could not confirm schedule changes.");
    for (const queue of retired) {
      if (upcoming.some((row) => row.id === queue.id)) {
        if (!journal.consumer(queue.id))
          throw conflict(
            "Cannot confirm the replacement queue consumer. Redeploy to finish setup.",
          );
        continue; // next.verify checked the journal against the live subscription.
      }
      const rows = await retiringConsumers(api, queue.id);
      const current = await api.inspect(id);
      if (
        !current?.includes(revision) ||
        !current.includes(marker) ||
        current.some(
          (tag) =>
            tag.startsWith(consumerPrefix(queue.id)) || tag === consumerReservation(queue.id),
        )
      )
        throw conflict("Cannot confirm retired consumer cleanup. Redeploy to finish setup.");
      if (rows.some((row) => row.script_name === api.name(id)))
        throw conflict("A retired consumer is still attached to the Worker.");
    }
  }

  return { ...next, preflight, reconcile, verify };
}
