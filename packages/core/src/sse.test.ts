import { describe, expect, it } from "vitest";
import { parseSSEChunks, type SSEEvent } from "./sse";

const encoder = new TextEncoder();

async function collect(bytes: Uint8Array, chunkSize: number): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  const chunks = (async function* () {
    for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.subarray(i, i + chunkSize);
  })();
  for await (const event of parseSSEChunks(chunks)) events.push(event);
  return events;
}

describe("parseSSEChunks", () => {
  it("frames events identically at every chunk size", async () => {
    const bytes = encoder.encode(
      "\r\n: ping\r\nevent: log\r\nid: 7\r\ndata: مرحبا\r\ndata:\r\n\r\n" +
        "retry: 5\rdata: cr only\r\rdata: lf\n\ndata: tail\r",
    );
    const expected = [
      { event: "log", data: "مرحبا\n", id: "7" },
      { event: "message", data: "cr only", id: "7", retry: 5 },
      { event: "message", data: "lf", id: "7", retry: 5 },
      { event: "message", data: "tail", id: "7", retry: 5 },
    ];
    for (let size = 1; size <= bytes.length; size++)
      expect(await collect(bytes, size), `chunk size ${size}`).toEqual(expected);
  });

  it("does not rescan a partial line for every chunk of a large event", async () => {
    const payload = "x".repeat(1024 * 1024);
    const bytes = encoder.encode(`data: ${payload}\n\n`);
    let searched = 0;
    const exec = RegExp.prototype.exec;
    const search = String.prototype.search;
    RegExp.prototype.exec = function (value: string) {
      if (this.source === "[\\r\\n]") searched += value.length - this.lastIndex;
      return exec.call(this, value);
    };
    String.prototype.search = function (this: string, pattern) {
      searched += this.length;
      return search.call(this, pattern as RegExp);
    };
    try {
      expect(await collect(bytes, 1024)).toEqual([{ event: "message", data: payload }]);
    } finally {
      RegExp.prototype.exec = exec;
      String.prototype.search = search;
    }
    // Work must follow the stream's size, not its size times its chunk count.
    expect(searched).toBeLessThan(bytes.length * 2);
  });
});
