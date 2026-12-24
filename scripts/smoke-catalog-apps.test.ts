import { describe, expect, it } from "bun:test";
import { retryThrottledPull } from "./smoke-catalog-apps";

const throttled = "toomanyrequests: retry-after: 229.835µs, allowed: 44000/minute";

describe("catalog image pull retries", () => {
  it("recovers from registry throttling during manifest and layer downloads", async () => {
    const delays: number[] = [];
    const errors = [
      `Error response from daemon: ${throttled}`,
      `error pulling image configuration: download failed after attempts=1: ${throttled}`,
    ];
    const result = await retryThrottledPull(
      "pull",
      async () => {
        const stderr = errors.shift();
        if (stderr) throw { stderr };
        return "downloaded";
      },
      async (ms) => {
        delays.push(ms);
      },
    );
    expect(result).toBe("downloaded");
    expect(delays.map((ms) => Math.floor(ms / 1_000))).toEqual([5, 15]);
  });

  it("propagates the last pull failure when the retry budget is exhausted", async () => {
    let attempts = 0;
    const pull = async () => {
      throw { stderr: "429 Too Many Requests", attempt: ++attempts };
    };
    await expect(retryThrottledPull("pull", pull, async () => {})).rejects.toMatchObject({
      attempt: 4,
    });
  });

  it("never replays setup commands, timeouts or unrelated pull errors", async () => {
    for (const [command, error] of [
      ["exec", { stderr: throttled }],
      ["pull", { stderr: throttled, killed: true }],
      ["pull", { stderr: "manifest unknown" }],
      ["pull", { stderr: "unauthorized" }],
    ] as const) {
      let attempts = 0;
      const run = async () => {
        attempts++;
        throw error;
      };
      await expect(retryThrottledPull(command, run, async () => {})).rejects.toBe(error);
      expect(attempts).toBe(1);
    }
  });
});
