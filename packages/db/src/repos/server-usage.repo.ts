import { eq, and, gte, lte, lt, asc } from "drizzle-orm";
import { affectedRows } from "../affected-rows";
import type { Database } from "../client";
import { serverUsage } from "../schema";

export type ServerUsageRow = typeof serverUsage.$inferSelect;
export type NewServerUsage = typeof serverUsage.$inferInsert;

export function createServerUsageRepo(db: Database) {
  return {
    /** First reading for a bucket wins, exactly as `resourceUsage.insertSamples`. */
    async insertSample(sample: NewServerUsage): Promise<boolean> {
      const result = await db.insert(serverUsage)
        .values(sample)
        .onConflictDoNothing({ target: [serverUsage.serverId, serverUsage.minute] });
      return affectedRows(result) > 0;
    },

    /** Ascending by minute, so the caller can difference the cumulative counters. */
    async querySamples(opts: {
      serverId: string;
      fromMinute: number;
      toMinute: number;
    }): Promise<ServerUsageRow[]> {
      return db
        .select()
        .from(serverUsage)
        .where(
          and(
            eq(serverUsage.serverId, opts.serverId),
            gte(serverUsage.minute, opts.fromMinute),
            lte(serverUsage.minute, opts.toMinute),
          ),
        )
        .orderBy(asc(serverUsage.minute));
    },

    async pruneOlderThan(beforeMinute: number): Promise<number> {
      const result = await db
        .delete(serverUsage)
        .where(lt(serverUsage.minute, beforeMinute));
      return affectedRows(result);
    },
  };
}
