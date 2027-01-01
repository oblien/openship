import { app } from "../../../src/app";
import { streamSSE } from "../../../src/lib/sse";
import { upgradeWebSocket } from "../../../src/lib/ws";

let release!: () => void;
const unsubscribed = new Promise<void>((resolve) => { release = resolve; });

app.get("/subscriber", (c) => streamSSE(c, async (stream) => {
  stream.onAbort(release);
  await unsubscribed;
}));
app.get("/socket", upgradeWebSocket(() => ({
  onOpen: (_, ws) => ws.send("connected"),
})));
app.get("/in-flight", async (c) => {
  // Send a first chunk so the parent knows this ordinary request is in flight.
  return c.body(new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("started"));
      await unsubscribed;
      controller.enqueue(new TextEncoder().encode("finished"));
      controller.close();
    },
  }));
});

await import("../../../src/server");
