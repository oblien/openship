import type { HostProcessSample } from "@repo/core";
import type { CommandExecutor } from "../types";

export interface ServerUsageDetail {
  /** Online cores, or 0 when the host did not report them. */
  cores: number;
  /** Cumulative bytes since boot across physical interfaces. */
  networkRxBytes: number;
  networkTxBytes: number;
  /** Cumulative bytes since boot across whole disks. */
  diskReadBytes: number;
  diskWriteBytes: number;
  /** The heaviest processes by CPU, then by memory, without duplicates. */
  processes: HostProcessSample[];
}

/**
 * The part of a host sample that `SERVER_STATS_COMMAND` does not carry: who is using
 * the CPU and memory, and the cumulative network and disk counters.
 *
 * Kept as its own command so the live server card, which only needs totals, does not
 * pay for a process-table walk on every refresh.
 *
 * Process CPU is a DELTA between two reads of /proc/<pid>/stat one second apart.
 * `ps -o pcpu` is not used: on Linux it is CPU time divided by the process lifetime,
 * so a daemon that has idled for a month and is now pegging a core reports ~0%.
 *
 * Linux only. Any other host reports zeros and an empty list, so the sampler still
 * stores the totals it has.
 */
export const SERVER_USAGE_DETAIL_COMMAND = String.raw`(
  set -eu
  export LC_ALL=C
  if [ "$(uname -s)" != Linux ]; then
    printf '{"cores":0,"netRx":0,"netTx":0,"diskRead":0,"diskWrite":0,"top":[]}\n'
    exit 0
  fi
  cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)
  tick=$(getconf CLK_TCK 2>/dev/null || echo 100)
  page=$(getconf PAGESIZE 2>/dev/null || echo 4096)
  # A process that exits mid-read makes cat fail for that one file only.
  snap() { cat /proc/[0-9]*/stat 2>/dev/null || true; }
  before=$(snap)
  sleep 1
  after=$(snap)
  rows=$( { printf '%s\n' "$before"; echo ---; printf '%s\n' "$after"; } | awk -v tick="$tick" -v page="$page" '
    $0 == "---" { second = 1; next }
    {
      # The name sits in parentheses and may itself contain spaces and parentheses,
      # so the fixed fields are counted from the LAST closing one.
      open_at = index($0, "(")
      close_at = 0
      for (i = length($0); i > open_at; i--) if (substr($0, i, 1) == ")") { close_at = i; break }
      if (!open_at || !close_at) next
      pid = substr($0, 1, open_at - 2)
      name = substr($0, open_at + 1, close_at - open_at - 1)
      split(substr($0, close_at + 2), f, " ")
      # After the name: f[12]=utime f[13]=stime (clock ticks), f[18]=threads, f[22]=rss (pages).
      used = f[12] + f[13]
      # A short-lived process can be replaced by a different one with the same PID.
      if (!second) { seen[pid] = used; started[pid] = f[20]; next }
      if (!(pid in seen) || started[pid] != f[20]) next
      delta = used - seen[pid]
      if (delta < 0) delta = 0
      # The name is printed into JSON below: keep only characters that need no escaping.
      gsub(/[^A-Za-z0-9._:@+-]/, "_", name)
      if (name == "") name = "_"
      printf "%.1f %.1f %d %s %d %.2f\n", delta * 100 / tick, f[22] * page / 1048576, pid, name, f[18], used / tick
    }')
  top=$( { printf '%s\n' "$rows" | sort -k1,1nr | head -n 8; printf '%s\n' "$rows" | sort -k2,2nr | head -n 8; } | awk '
    NF == 6 && !listed[$3]++ { printf "%s{\"pid\":%d,\"name\":\"%s\",\"cpu\":%s,\"memMb\":%s,\"threads\":%d,\"cpuSeconds\":%s}", (n++ ? "," : ""), $3, $4, $1, $2, $5, $6 }')
  # Physical interfaces only: container and bridge devices carry the same bytes again.
  set -- $(cat /proc/net/dev | awk '
    NR > 2 { sub(/:/, " "); if ($1 ~ /^(lo|veth|docker|br-|virbr|cni|flannel|cali|kube|tunl|dummy)/) next; rx += $2; tx += $10 }
    END { printf "%.0f %.0f", rx, tx }')
  net_rx=$1; net_tx=$2
  # Whole disks only: a partition repeats the bytes of the disk it is on.
  set -- $(cat /proc/diskstats | awk '
    $3 ~ /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme[0-9]+n[0-9]+|mmcblk[0-9]+)$/ { r += $6; w += $10 }
    END { printf "%.0f %.0f", r * 512, w * 512 }')
  disk_r=$1; disk_w=$2
  printf '{"cores":%d,"netRx":%s,"netTx":%s,"diskRead":%s,"diskWrite":%s,"top":[%s]}\n' "$cores" "$net_rx" "$net_tx" "$disk_r" "$disk_w" "$top"
)`;

const count = (value: unknown): number =>
  typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : 0;

export async function readServerUsageDetail(executor: CommandExecutor): Promise<ServerUsageDetail> {
  const raw = JSON.parse(await executor.exec(SERVER_USAGE_DETAIL_COMMAND, { timeout: 15_000 })) as Record<string, unknown>;
  const top = Array.isArray(raw.top) ? (raw.top as Record<string, unknown>[]) : [];
  return {
    cores: Math.floor(count(raw.cores)),
    networkRxBytes: count(raw.netRx),
    networkTxBytes: count(raw.netTx),
    diskReadBytes: count(raw.diskRead),
    diskWriteBytes: count(raw.diskWrite),
    processes: top
      .slice(0, 16)
      .filter((row) => row && typeof row.name === "string" && row.name.length > 0 && row.name.length <= 64)
      .map((row) => ({
        pid: Math.floor(count(row.pid)),
        name: row.name as string,
        cpuPercent: count(row.cpu),
        memoryMb: count(row.memMb),
        ...(row.threads != null && { threads: Math.floor(count(row.threads)) }),
        ...(row.cpuSeconds != null && { cpuSeconds: count(row.cpuSeconds) }),
      })),
  };
}
