-- Whole-host resource history: the series behind the server page's usage charts.
--
-- resource_usage (0085) records what each app uses. A host also runs things no
-- project owns (the edge, the mail engine, hand-installed services), so "is the box
-- full, and with what" needs the host's own reading. The reader subtracts the
-- projects from it and reports the remainder.
--
-- Same conventions as resource_usage: integer epoch-minute bucket floored to 5,
-- a unique (server, minute) index so a repeated sweep is a no-op, and CUMULATIVE
-- byte counters that the reader differences (a reboot resets them).
CREATE TABLE IF NOT EXISTS "server_usage" (
  "id" text PRIMARY KEY NOT NULL,
  "server_id" text NOT NULL REFERENCES "servers"("id") ON DELETE CASCADE,
  "minute" integer NOT NULL,
  -- Share of the whole host, 0-100. resource_usage.cpu_percent is per-core instead.
  "cpu_percent" real DEFAULT 0 NOT NULL,
  -- Online cores at sample time, to convert a project's per-core percent. 0 = unknown.
  "cpu_cores" integer DEFAULT 0 NOT NULL,
  "load1" real DEFAULT 0 NOT NULL,
  "memory_used_mb" real DEFAULT 0 NOT NULL,
  "memory_total_mb" real DEFAULT 0 NOT NULL,
  -- Root filesystem only.
  "disk_used_mb" real DEFAULT 0 NOT NULL,
  "disk_total_mb" real DEFAULT 0 NOT NULL,
  "network_rx_bytes" bigint DEFAULT 0 NOT NULL,
  "network_tx_bytes" bigint DEFAULT 0 NOT NULL,
  "disk_read_bytes" bigint DEFAULT 0 NOT NULL,
  "disk_write_bytes" bigint DEFAULT 0 NOT NULL,
  -- [{ pid, name, cpuPercent, memoryMb }]: the heaviest processes by CPU and by memory.
  "top_processes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "uq_server_usage_server_minute"
  ON "server_usage" ("server_id", "minute");
--> statement-breakpoint
-- A project's current server may differ from the one that recorded a sample.
-- Older rows have unknown placement and remain available in project history.
ALTER TABLE "resource_usage" ADD COLUMN "server_id" text;
