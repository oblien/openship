import {
  pgTable,
  text,
  timestamp,
  integer,
  bigint,
  real,
  jsonb,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { servers } from "./servers";

/** One heavy process at sample time. `cpuPercent` is per-CORE, so 200 = two full cores. */
export interface ServerUsageProcess {
  pid: number;
  name: string;
  cpuPercent: number;
  memoryMb: number;
}

/**
 * Whole-host resource samples, one row per server per `RESOURCE_BUCKET_MINUTES`.
 *
 * `resource_usage` answers "what is this app using". It cannot answer "is the box
 * full", because a host also runs things no project owns: the edge, the mail engine,
 * a database installed by hand. This is the host's own reading, so the reader can
 * subtract the projects from it and show what is left over.
 *
 * Same conventions as `resource_usage`: integer epoch-minute bucket, unique
 * (scope, bucket) so a repeated sweep is a no-op, cumulative byte counters that the
 * reader differences.
 */
export const serverUsage = pgTable(
  "server_usage",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),

    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),

    /** Bucket start in epoch minutes, floored to a RESOURCE_BUCKET_MINUTES multiple. */
    minute: integer("minute").notNull(),

    /** Share of the WHOLE host, 0-100. Unlike `resource_usage.cpu_percent`, never >100. */
    cpuPercent: real("cpu_percent").notNull().default(0),
    /** Online cores at sample time. Converts a project's per-core percent to host share. 0 = unknown. */
    cpuCores: integer("cpu_cores").notNull().default(0),
    load1: real("load1").notNull().default(0),

    memoryUsedMb: real("memory_used_mb").notNull().default(0),
    memoryTotalMb: real("memory_total_mb").notNull().default(0),

    /** Root filesystem only, the same reading the live server card shows. */
    diskUsedMb: real("disk_used_mb").notNull().default(0),
    diskTotalMb: real("disk_total_mb").notNull().default(0),

    /** CUMULATIVE since boot. Readers difference consecutive samples; a reboot resets them. */
    networkRxBytes: bigint("network_rx_bytes", { mode: "number" }).notNull().default(0),
    networkTxBytes: bigint("network_tx_bytes", { mode: "number" }).notNull().default(0),
    diskReadBytes: bigint("disk_read_bytes", { mode: "number" }).notNull().default(0),
    diskWriteBytes: bigint("disk_write_bytes", { mode: "number" }).notNull().default(0),

    /** The heaviest processes by CPU and by memory, so "everything else" has names. */
    topProcesses: jsonb("top_processes").$type<ServerUsageProcess[]>().notNull().default([]),

    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    // Idempotent sweeps, and the only read is "this server over this window".
    uniqueIndex("uq_server_usage_server_minute").on(t.serverId, t.minute),
  ],
);
