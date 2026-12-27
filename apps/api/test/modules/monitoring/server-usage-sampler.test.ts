import { describe, expect, it, vi } from "vitest";
import { db, eq, repos, schema } from "@repo/db";
import { SERVER_STATS_COMMAND, SERVER_USAGE_DETAIL_COMMAND, type CommandExecutor } from "@repo/adapters";
import { runServerUsageSampleSweep } from "@repo/platform/engine/modules/monitoring/server-usage-sampler";
import { seedOrg } from "../../helpers/seed";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@repo/platform/engine/lib/server-execution", () => ({ withServerExecution: execute }));

describe("server usage sampling", () => {
  it("keeps independent samples across organizations and retries only add missing readings", async () => {
    const a = await seedOrg();
    const b = await seedOrg();
    await db.insert(schema.servers).values([
      { id: "expired", organizationId: a.organizationId, sshHost: "old.example.test" },
      { id: "good", organizationId: b.organizationId, sshHost: "good.example.test" },
      { id: "partial", organizationId: b.organizationId, sshHost: "partial.example.test" },
    ]);
    const MB = 1024 * 1024;
    execute.mockImplementation(async (_org: string, id: string, run: (executor: Pick<CommandExecutor, "exec">) => Promise<unknown>) => {
      if (id === "expired") await db.delete(schema.servers).where(eq(schema.servers.id, id));
      return run({
        async exec(command: string) {
          if (command === SERVER_STATS_COMMAND) {
            return JSON.stringify({
              cpu: 25, memUsed: 2 * MB, memTotal: 8 * MB, memAvail: 6 * MB,
              diskUsed: MB, diskTotal: 8 * MB, diskAvail: 7 * MB,
              uptime: "300", load1: "1", load5: "0.2", load15: "0.1",
            });
          }
          if (command !== SERVER_USAGE_DETAIL_COMMAND || id === "partial") throw new Error("no detail");
          return '{"cores":4,"netRx":500,"netTx":200,"diskRead":20,"diskWrite":10,"top":[]}';
        },
      });
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      expect(await runServerUsageSampleSweep()).toEqual({ servers: 3, samples: 2, unreachable: 1 });
      expect(execute).toHaveBeenCalledWith(a.organizationId, "expired", expect.any(Function));
      expect(execute).toHaveBeenCalledWith(b.organizationId, "good", expect.any(Function));
      expect(await runServerUsageSampleSweep()).toEqual({ servers: 2, samples: 0, unreachable: 0 });
      const query = (serverId: string) =>
        repos.serverUsage.querySamples({ serverId, fromMinute: 30_000_000, toMinute: 30_000_000 });
      expect(await query("good")).toMatchObject([{ memoryUsedMb: 2, cpuCores: 4, networkRxBytes: 500 }]);
      expect(await query("partial")).toMatchObject([{ memoryUsedMb: 2, cpuCores: 0, topProcesses: [] }]);
      expect(await repos.serverUsage.pruneOlderThan(30_000_001)).toBe(2);
    } finally {
      now.mockRestore();
    }
  });
});
