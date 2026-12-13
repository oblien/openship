import { afterEach, expect, it, vi } from "vitest";
import type { WorkerChange } from "@repo/core";
import type { WorkerTransport } from "./index";
import { changedWorkerEvents } from "./event-change";
import { consumerReceipt, eventMarker } from "./events";
import { publicationJournal } from "./publication";

afterEach(() => vi.unstubAllGlobals());

it("does not verify a read-only recovery until every retired consumer is gone", async () => {
  const queue = { id: "b".repeat(32), name: "jobs", source: "jobs" };
  const change: WorkerChange = {
    activeId: "old",
    versionId: "v1",
    revision: "before",
    previous: {
      credentialId: "cf",
      kind: "node",
      events: { config: { queues: { consumers: [{ queue: "jobs" }] } }, queues: [queue] },
    },
    next: { credentialId: "cf", kind: "node" },
  };
  const row = { consumer_id: "old", type: "worker", script_name: "web" };
  const tags = [
    "after",
    eventMarker({ config: { triggers: { crons: [] } }, queues: [] }),
    consumerReceipt(queue.id, row),
  ];
  const api = {
    token: "test",
    account: "account",
    inspect: async () => tags,
    name: () => "web",
    script: () => "/script",
  } as unknown as WorkerTransport;
  const consumers = [row];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBeUndefined();
    return Response.json({
      success: true,
      result: url.endsWith("/schedules") ? { schedules: [] } : consumers,
    });
  });
  vi.stubGlobal("fetch", fetch);
  const events = changedWorkerEvents(
    api,
    "id",
    tags,
    change,
    true,
    vi.fn(),
    publicationJournal("web", "after"),
  );
  consumers.length = 0;
  await expect(events.verify("after")).rejects.toThrow(/retired consumer cleanup/);
  tags.pop();
  consumers.push(row);
  await expect(events.verify("after")).rejects.toThrow(/still attached/);
  consumers.length = 0;
  await expect(events.verify("after")).resolves.toBeUndefined();
});
