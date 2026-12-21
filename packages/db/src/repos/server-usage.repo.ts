import { eq, and, gte, lte, lt, asc } from "drizzle-orm";
import type { Database } from "../client";
import { serverUsage } from "../schema";

export type ServerUsageRow = typeof serverUsage.$inferSelect;
export type NewServerUsage = typeof serverUsage.$inferInsert;

export function createServerUsageRepo(db: Database) {
  return {
    /** First reading for a bucket wins, exactly as `resourceUsage.insertSamples`. */
    async insertSamples(rows: NewServerUsage[]): Promise<void> {
      if (rows.length === 0) return;
      await db
        .insert(serverUsage)
        .values(rows)
        .onConflictDoNothing({ target: [serverUsage.serverId, serverUsage.minute] });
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
      const rows = await db
        .delete(serverUsage)
        .where(lt(serverUsage.minute, beforeMinute))
        .returning();
      return rows.length;
    },
  };
}
