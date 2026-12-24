import { describe, expect, it } from "vitest";
import { readServerUsageDetail } from "./server-usage-detail";

const executor = (output: string) => ({ exec: async () => output }) as never;

describe("readServerUsageDetail", () => {
  it("maps the command's JSON onto the detail shape", async () => {
    const detail = await readServerUsageDetail(
      executor(
        '{"cores":4,"netRx":1300,"netTx":2400,"diskRead":56320,"diskWrite":112640,"top":[{"pid":10,"name":"node","cpu":200.0,"memMb":100.5,"threads":6,"cpuSeconds":14.15}]}',
      ),
    );
    expect(detail).toEqual({
      cores: 4,
      networkRxBytes: 1300,
      networkTxBytes: 2400,
      diskReadBytes: 56320,
      diskWriteBytes: 112640,
      processes: [{ pid: 10, name: "node", cpuPercent: 200, memoryMb: 100.5, threads: 6, cpuSeconds: 14.15 }],
    });
  });

  it("treats a host that reports nothing as zeros, not as bad data", async () => {
    // What the command prints off Linux.
    const detail = await readServerUsageDetail(
      executor('{"cores":0,"netRx":0,"netTx":0,"diskRead":0,"diskWrite":0,"top":[]}'),
    );
    expect(detail.processes).toEqual([]);
    expect(detail.cores).toBe(0);
  });

  it("drops nameless rows and never lets a negative or non-numeric figure through", async () => {
    const detail = await readServerUsageDetail(
      executor('{"cores":"x","netRx":-5,"top":[{"pid":1,"name":"","cpu":1,"memMb":1},{"pid":2,"name":"ok","cpu":-3,"memMb":"n"}]}'),
    );
    expect(detail.cores).toBe(0);
    expect(detail.networkRxBytes).toBe(0);
    expect(detail.processes).toEqual([{ pid: 2, name: "ok", cpuPercent: 0, memoryMb: 0 }]);
  });

  it("rejects output that is not JSON, so the sampler stores the reading without detail", async () => {
    await expect(readServerUsageDetail(executor("sh: awk: not found"))).rejects.toThrow();
  });
});
