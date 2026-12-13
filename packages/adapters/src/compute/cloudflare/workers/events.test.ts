import { afterEach, describe, expect, it, vi } from "vitest";
import { projectLifecycleCapabilities, type WorkerEventApproval } from "@repo/core";
import {
  assertWorkerPausable,
  consumerReceipt,
  consumerReservation,
  eventMarker,
  workerEvents,
} from "./events";
import { managedWorker } from "./release";
import { publicationJournal } from "./publication";
import type { WorkerTransport } from "./index";

const queue = { source: "jobs", name: "actual-jobs", id: "a".repeat(32) };
const approval: WorkerEventApproval = {
  config: {
    queues: {
      producers: [{ binding: "JOBS", queue: "jobs" }],
      consumers: [{ queue: "jobs", max_batch_timeout: 2 }],
    },
    triggers: { crons: ["5 * * * *"] },
  },
  queues: [queue],
};
const api = {
  token: "test",
  account: "acct",
  script: () => "/script",
  name: () => "owned",
  inspect: vi.fn(),
} as unknown as WorkerTransport;
const consumer = {
  type: "worker",
  script_name: "owned",
  consumer_id: "consumer",
  settings: { max_wait_time_ms: 2000 },
};
const tags = [
  workerEvents(api, "site", null, approval)!.marker,
  "revision",
  consumerReceipt(queue.id, consumer),
];
const confirmServing = async () => "pinned";
function fixture() {
  const state = {
    queueId: queue.id,
    rejectStop: false,
    consumers: [consumer],
    schedules: [{ cron: "5 * * * *" }],
    writes: [] as string[],
  };
  vi.mocked(api.inspect).mockResolvedValue(tags);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (init.method && init.method !== "GET") state.writes.push(init.method + " " + path);
      if (init.method === "PUT" && path.endsWith("/schedules")) {
        if (state.rejectStop) return Response.json({ success: false }, { status: 403 });
        state.schedules = JSON.parse(String(init.body));
      }
      const result = path.endsWith("/queues")
        ? [{ queue_id: state.queueId, queue_name: queue.name }]
        : path.endsWith("/consumers")
          ? state.consumers
          : { schedules: state.schedules };
      return Response.json({ success: true, result });
    }),
  );
  return { state, events: workerEvents(api, "site", tags, approval)! };
}
afterEach(() => vi.unstubAllGlobals());

describe("Worker event reconciliation", () => {
  it("checks live schedules before pausing or deleting a Worker without event tags", async () => {
    const { state } = fixture();
    vi.mocked(api.inspect).mockResolvedValue(["openship-rev-owned"]);
    const worker = managedWorker(
      { ...api, listDomains: async () => [] },
      {} as Parameters<typeof managedWorker>[1],
    );
    await expect(assertWorkerPausable("test", "/script", [])).rejects.toThrow(/schedules/);
    await expect(worker.checkRemoval("project")).rejects.toThrow(/schedules/);
    await expect(worker.remove("project")).rejects.toThrow(/schedules/);
    expect(state.writes).toEqual([]);
    state.schedules = [];
    await assertWorkerPausable("test", "/script", []);
    await worker.remove("project");
    expect(state.writes).toEqual(["DELETE /client/v4/script"]);
  });

  it("does not offer an HTTP-only pause version for event handlers", () => {
    const project = { activeDeploymentId: "current", cloudflareRelease: { events: approval } };
    expect(
      projectLifecycleCapabilities({
        ...project,
        cloudflareRelease: { events: { config: { triggers: { crons: [] } }, queues: [] } },
      }).toggle,
    ).toBe(true);
    expect(projectLifecycleCapabilities(project).toggle).toBe(false);
    expect(projectLifecycleCapabilities({ ...project, cloudflareRelease: {} }).toggle).toBe(true);
  });
  it.each([
    { exports: { Room: { type: "durable-object" as const, storage: "sqlite" as const } } },
    { migrations: [{ tag: "v1", new_classes: ["Room"] }] },
  ])("protects Durable Object state without any namespace bindings (%j)", async (config) => {
    const events = workerEvents(api, "site", null, { config, queues: [] })!;
    expect(events.bindings).toEqual([]);
    await expect(events.checkRemoval()).rejects.toThrow(/Durable Object state/);
  });

  it("reserves one tag per missing consumer without treating a reservation as ownership", async () => {
    fixture();
    const first = workerEvents(api, "site", null, approval)!;
    expect(first.reservations).toHaveLength(1);
    const pending = [first.marker, ...first.reservations];
    const retry = workerEvents(api, "site", pending, approval)!;
    expect(retry.reservations).toEqual([]);
    await expect(retry.preflight()).rejects.toThrow(/ownership/);
    expect(workerEvents(api, "site", tags, approval)!.reservations).toEqual([]);
  });

  it("maps producer names, checks settings and leaves matching triggers unchanged on retry", async () => {
    const { state, events } = fixture();
    expect(events.bindings).toEqual([{ type: "queue", name: "JOBS", queue_name: "actual-jobs" }]);
    await events.preflight();
    await events.reconcile("revision", confirmServing);
    expect(state.writes).toEqual([]);
    const owned = [...tags, "openship-rev-owned"];
    vi.mocked(api.inspect).mockResolvedValue(owned);
    await workerEvents(api, "site", owned, approval)!.detach();
    expect(state.schedules).toEqual([]);
    expect(state.writes).toEqual([
      "PUT /client/v4/script/schedules",
      "DELETE /client/v4/accounts/acct/queues/" + queue.id + "/consumers/consumer",
    ]);
  });
  it("keeps the consumer attached if a verified schedule cannot be stopped", async () => {
    const { state } = fixture();
    const owned = [...tags, "openship-rev-owned"];
    vi.mocked(api.inspect).mockResolvedValue(owned);
    state.rejectStop = true;
    await expect(workerEvents(api, "site", owned, approval)!.detach()).rejects.toMatchObject({
      providerStatus: 403,
    });
    expect(state.writes).toEqual(["PUT /client/v4/script/schedules"]);
    expect(state.schedules).toHaveLength(1);
  });

  it.each(["queue", "schedule"])(
    "rechecks %s changes after first upload before attaching anything",
    async (drift) => {
      const { state } = fixture();
      state.consumers = [];
      const save = vi.fn();
      const events = workerEvents(api, "site", null, approval, save)!;
      await events.preflight();
      if (drift === "queue") state.queueId = "b".repeat(32);
      else state.schedules = [{ cron: "0 * * * *" }];
      await expect(events.reconcile("revision", confirmServing)).rejects.toThrow(
        /queue was renamed|schedules differ/,
      );
      expect(save).not.toHaveBeenCalled();
      expect(state.writes).toEqual([]);
    },
  );

  it.each(["consumer", "receipt", "schedule"])(
    "checks traffic before writing the %s",
    async (operation) => {
      const { state } = fixture();
      const proof = consumerReceipt(queue.id, consumer);
      const journal = publicationJournal("owned", "revision", {
        saved: {
          resource: "owned",
          revision: "revision",
          stage: "configuring",
          consumers:
            operation === "receipt"
              ? { [queue.id]: { id: consumer.consumer_id, proof } }
              : undefined,
        },
        save: vi.fn(),
      });
      if (operation === "consumer") state.consumers = [];
      if (operation === "receipt") vi.mocked(api.inspect).mockResolvedValue(tags.slice(0, 2));
      state.schedules = [];
      const save = vi.fn();
      const events = workerEvents(api, "site", tags, approval, save, journal)!;
      const changed = vi.fn().mockRejectedValue(new Error("traffic changed"));
      await expect(events.reconcile("revision", changed)).rejects.toThrow(/traffic changed/);
      expect(save).not.toHaveBeenCalled();
      expect(state.writes).toEqual([]);
    },
  );

  it("checks the current revision immediately before attaching a consumer", async () => {
    const { state } = fixture();
    state.consumers = [];
    const untagged = tags.slice(0, 2);
    vi.mocked(api.inspect)
      .mockResolvedValueOnce(untagged)
      .mockResolvedValue([untagged[0], "new-revision"]);
    const events = workerEvents(api, "site", untagged, approval, vi.fn())!;
    await expect(events.reconcile("revision", confirmServing)).rejects.toThrow(/Worker changed/);
    expect(state.writes).toEqual([]);
  });

  it("does not register a schedule after its consumer disappears", async () => {
    const { state, events } = fixture();
    state.schedules = [];
    let scheduleReads = 0;
    const read = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await read(url, init);
      if (String(url).endsWith("/schedules") && ++scheduleReads === 2) state.consumers = [];
      return response;
    });
    await expect(events.reconcile("revision", confirmServing)).rejects.toThrow(/consumer.*missing/);
    expect(state.writes).toEqual([]);
  });

  it("leaves a consumer alone when its receipt is removed after stopping cron", async () => {
    const { state } = fixture();
    const owned = [...tags, "openship-rev-owned"];
    vi.mocked(api.inspect)
      .mockResolvedValueOnce(owned)
      .mockResolvedValue(owned.filter((tag) => tag !== tags[2]));
    await expect(workerEvents(api, "site", owned, approval)!.detach()).rejects.toThrow(
      /Worker changed/,
    );
    expect(state.writes).toEqual(["PUT /client/v4/script/schedules"]);
  });

  it("requires actual, approved attachments on resumption", async () => {
    const { state, events } = fixture();
    await events.verify("revision");
    state.consumers = [];
    await expect(events.verify("revision")).rejects.toThrow(/consumer.*missing/);
    state.consumers = [{ ...consumer, consumer_id: "foreign" }];
    await expect(events.verify("revision")).rejects.toThrow(/ownership/);
    state.consumers = [consumer];
    state.schedules = [];
    await expect(events.verify("revision")).rejects.toThrow(/schedules are missing/);
    expect(state.writes).toEqual([]);
  });

  it("refuses conflicting consumers, changed queues and conflicting schedules without writing", async () => {
    const { state, events } = fixture();
    state.queueId = "b".repeat(32);
    await expect(events.preflight()).rejects.toThrow(/renamed/);
    state.queueId = queue.id;
    state.consumers = [{ ...consumer, script_name: "foreign" }];
    await expect(events.preflight()).rejects.toThrow(/consumer/);
    await expect(events.detach()).rejects.toThrow(/consumer/);
    state.consumers = [{ ...consumer, settings: { max_wait_time_ms: 5000 } }];
    await expect(events.preflight()).rejects.toThrow(/consumer/);
    state.consumers = [consumer];
    state.schedules = [{ cron: "0 2 * * *" }];
    await expect(events.preflight()).rejects.toThrow(/schedules/);
    await expect(events.detach()).rejects.toThrow(/schedules/);
    expect(state.writes).toEqual([]);
  });
  it("repairs the tag only for the exact consumer returned by the earlier POST", async () => {
    const { state } = fixture();
    const untagged = tags.slice(0, 2);
    vi.mocked(api.inspect).mockResolvedValue(untagged);
    const proof = consumerReceipt(queue.id, consumer);
    const journal = publicationJournal("owned", "revision", {
      saved: {
        resource: "owned",
        revision: "revision",
        stage: "configuring",
        consumers: { [queue.id]: { id: consumer.consumer_id, proof } },
      },
      save: vi.fn(),
    });
    const saveTags = vi.fn(async (_id: string, next: string[]) => {
      vi.mocked(api.inspect).mockResolvedValue(next);
    });
    const events = workerEvents(api, "site", untagged, approval, saveTags, journal)!;
    state.consumers = [];
    await expect(events.reconcile("revision", confirmServing)).rejects.toThrow(/missing/);
    state.consumers = [{ ...consumer, consumer_id: "replacement" }];
    await expect(events.reconcile("revision", confirmServing)).rejects.toThrow(/ownership/);
    state.consumers = [{ ...consumer, settings: { max_wait_time_ms: 1000 } }];
    await expect(events.reconcile("revision", confirmServing)).rejects.toThrow(/settings/);
    expect(saveTags).not.toHaveBeenCalled();
    state.consumers = [consumer];
    await events.preflight();
    await events.reconcile("revision", confirmServing);
    expect(saveTags).toHaveBeenCalledExactlyOnceWith("site", [...untagged, proof]);
    expect(state.writes).toEqual([]);
  });

  it("requires a successful account inventory before ignoring a consumer 404 on cleanup", async () => {
    const { events, state } = fixture();
    const missing = () => Response.json({ success: false }, { status: 404 });
    const ok = (result: unknown) => Response.json({ success: true, result });
    const lookup = (inventory: Response) => {
      vi.mocked(fetch)
        .mockResolvedValueOnce(ok({ schedules: state.schedules }))
        .mockResolvedValueOnce(missing())
        .mockResolvedValueOnce(inventory);
    };
    lookup(ok([{ queue_id: queue.id, queue_name: queue.name }]));
    await expect(events.detach()).rejects.toMatchObject({ providerStatus: 404 });
    lookup(Response.json({ success: false }, { status: 403 }));
    await expect(events.detach()).rejects.toMatchObject({ providerStatus: 403 });
    lookup(
      Response.json({ success: true, result: [], result_info: { total_pages: 2, total_count: 1 } }),
    );
    vi.mocked(fetch).mockResolvedValueOnce(ok([{ queue_id: queue.id, queue_name: queue.name }]));
    await expect(events.detach()).rejects.toMatchObject({ providerStatus: 404 });
    lookup(
      Response.json({ success: true, result: [], result_info: { total_pages: 1, total_count: 1 } }),
    );
    await expect(events.detach()).rejects.toMatchObject({ providerStatus: 502 });
    state.schedules = [];
    lookup(ok([{ queue_id: "b".repeat(32), queue_name: queue.name }]));
    await events.detach();
    expect(state.writes).toEqual([]);
  });

  it("blocks redeploy and detach when a queue-only Worker gains an unapproved schedule", async () => {
    const { state } = fixture();
    const onlyQueue = { config: { queues: approval.config.queues }, queues: [queue] };
    const marker = workerEvents(api, "site", null, onlyQueue)!.marker;
    const current = [marker, consumerReceipt(queue.id, consumer), "openship-rev-owned"];
    vi.mocked(api.inspect).mockResolvedValue(current);
    const events = workerEvents(api, "site", current, onlyQueue)!;
    await expect(events.preflight()).rejects.toThrow(/schedules differ/);
    await expect(events.verify("openship-rev-owned")).rejects.toThrow(/schedules differ/);
    await expect(events.detach()).rejects.toThrow(/schedules differ/);
    expect(state.writes).toEqual([]);
  });

  it("checks all consumer identities before deleting the first one", async () => {
    const { state } = fixture();
    state.schedules = [];
    const second = { source: "more", name: "other", id: "b".repeat(32) };
    const multiple = {
      queues: [queue, second],
      config: { queues: { consumers: [{ queue: "jobs" }, { queue: "more" }] } },
    };
    const marker = workerEvents(api, "site", null, multiple)!.marker;
    const proofs = [
      marker,
      consumerReceipt(queue.id, consumer),
      consumerReceipt(second.id, { ...consumer, consumer_id: "previous" }),
    ];
    await expect(workerEvents(api, "site", proofs, multiple)!.detach()).rejects.toThrow(
      /ownership/,
    );
    expect(state.writes).toEqual([]);
  });
  it("resumes a partially completed detach without touching a replacement", async () => {
    const second = { source: "more", name: "other", id: "b".repeat(32) };
    const multiple = {
      queues: [queue, second],
      config: { queues: { consumers: [{ queue: "jobs" }, { queue: "more" }] } },
    };
    const marker = workerEvents(api, "site", null, multiple)!.marker;
    const proofs = [
      marker,
      "openship-rev-owned",
      consumerReceipt(queue.id, consumer),
      consumerReceipt(second.id, consumer),
    ];
    vi.mocked(api.inspect).mockResolvedValue(proofs);
    const events = workerEvents(api, "site", proofs, multiple)!;
    const removed = new Set<string>();
    const attempts: string[] = [];
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.endsWith("/schedules"))
          return Response.json({ success: true, result: { schedules: [] } });
        const id = url.includes(second.id) ? second.id : queue.id;
        if (init.method === "DELETE") {
          attempts.push(id);
          if (id === second.id && fail) {
            fail = false;
            return Response.json({ success: false }, { status: 503 });
          }
          removed.add(id);
        }
        return Response.json({ success: true, result: removed.has(id) ? [] : [consumer] });
      }),
    );
    await expect(events.detach()).rejects.toThrow();
    await events.detach();
    expect(attempts).toEqual([queue.id, second.id, second.id]);
  });
  it("blocks a same-script replacement or changes to default settings", async () => {
    const { state, events } = fixture();
    for (const row of [
      { ...consumer, consumer_id: "new" },
      { ...consumer, settings: { ...consumer.settings, max_retries: 7 } },
    ]) {
      state.consumers = [row];
      await expect(events.preflight()).rejects.toThrow(/ownership/);
      await expect(events.detach()).rejects.toThrow(/ownership/);
    }
    expect(state.writes).toEqual([]);
  });
  it("checks the event approval and release marker before recovery", async () => {
    const { events, state } = fixture();
    expect(() => workerEvents(api, "site", tags)).toThrow();
    expect(() => workerEvents(api, "site", tags, { ...approval, queues: [] })).toThrow();
    expect(() => workerEvents(api, "site", ["owner"], approval)).toThrow();
    await expect(events.reconcile("other", confirmServing)).rejects.toThrow(/changed/);
    expect(state.writes).toEqual([]);
  });
  it("applies only creation steps on first upload and protects Durable Object state from teardown", async () => {
    const durable: WorkerEventApproval = {
      queues: [],
      config: {
        durable_objects: {
          bindings: [
            { name: "A", class_name: "First" },
            { name: "B", class_name: "Second" },
          ],
        },
        migrations: [
          { tag: "v1", new_classes: ["First"] },
          { tag: "v2", new_sqlite_classes: ["Second"] },
        ],
      },
    };
    const first = workerEvents(api, "site", null, durable)!;
    expect(first.metadata.migrations).toEqual({
      new_tag: "v2",
      steps: [{ new_classes: ["First"] }, { new_sqlite_classes: ["Second"] }],
    });
    const next = workerEvents(api, "site", [first.marker], durable)!;
    expect(next.metadata.migrations).toBeUndefined();
    await expect(next.detach()).rejects.toThrow(/Durable Object state/);
  });
});

it("blocks pause during consumer retirement even with an empty schedule marker", async () => {
  const marker = eventMarker({ config: { triggers: { crons: [] } }, queues: [] });
  const proof = consumerReceipt(queue.id, { consumer_id: "pending", type: "worker" });
  for (const tag of [proof, consumerReservation(queue.id)]) {
    await expect(assertWorkerPausable("token", "/script", [marker, tag])).rejects.toThrow(
      /queue consumer/,
    );
  }
});
