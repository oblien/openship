import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { expect, it } from "vitest";
import { freePort, startApi, stopApi } from "./fixtures/instance-api";

it("drains HTTP and closes live subscribers on SIGTERM before the forced deadline", async () => {
  const dbDir = await mkdtemp(join(tmpdir(), "openship-shutdown-"));
  const loader = createRequire(import.meta.url).resolve("tsx");
  const api = await startApi({
    dbDir,
    port: await freePort(),
    secret: "shutdown-subscriber-test-000000000000000000",
    runtime: "node",
    entry: join(import.meta.dirname, "fixtures/shutdown-subscribers.ts"),
    environment: { NODE_OPTIONS: "--import=" + pathToFileURL(loader).href },
  });
  const ws = new WebSocket(api.baseUrl.replace("http:", "ws:") + "/socket");
  try {
    expect(String((await once(ws, "message"))[0])).toBe("connected");
    const subscriber = await fetch(api.baseUrl + "/subscriber");
    expect(subscriber.headers.get("content-type")).toContain("text/event-stream");
    const response = await fetch(api.baseUrl + "/in-flight");
    const body = response.body!.getReader();
    expect(new TextDecoder().decode((await body.read()).value)).toBe("started");

    const closed = once(ws, "close");
    await stopApi(api);
    expect(api.child.exitCode, api.logs()).toBe(0);
    expect((await closed)[0]).toBe(1012);
    expect(await subscriber.text()).toContain(": ok");
    expect(new TextDecoder().decode((await body.read()).value)).toBe("finished");
    expect((await body.read()).done).toBe(true);
  } finally {
    ws.terminate();
    await stopApi(api);
    await rm(dbDir, { recursive: true, force: true });
  }
});
