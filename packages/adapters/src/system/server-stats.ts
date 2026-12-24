import type { CommandExecutor } from "../types";

export interface ServerStats {
  cpu: number;
  /** Online logical processors. Activity can also request the Linux interval per CPU. */
  cpuCores?: number;
  cpuByCore?: { id: number; percent: number }[];
  memTotal: number;
  memUsed: number;
  memAvail: number;
  diskTotal: number;
  diskUsed: number;
  diskAvail: number;
  uptime: string;
  load1: string;
  load5: string;
  load15: string;
}

/** One host-side sample, shared by HTTP and native server monitoring. */
function serverStatsCommand(perCore: boolean) {
  return String.raw`(
  set -eu
  export LC_ALL=C
  cpu_details=""
  case "$(uname -s)" in
    Darwin)
      # The final iostat row is an interval sample, not the average since boot.
      cpu_pct=$(iostat -c 2 -w 1 | awk 'END {
        if (NF < 6 || $(NF-3) !~ /^[0-9.]+$/) exit 1
        printf "%.0f", 100-$(NF-3)
      }')
      [ "$cpu_pct" -ge 0 ] || cpu_pct=0
      [ "$cpu_pct" -le 100 ] || cpu_pct=100
      cores=$(sysctl -n hw.logicalcpu 2>/dev/null || true)
      case "$cores" in ""|0|*[!0-9]*) ;; *) cpu_details=$(printf ',"cpuCores":%d' "$cores") ;; esac
      mem_t=$(sysctl -n hw.memsize)
      # vm_stat prints free, inactive and speculative pages separately.
      mem_a=$(vm_stat | awk '
        /page size of/ { p=$8 }
        /Pages free:/ { free=$3 }
        /Pages inactive:/ { inactive=$3 }
        /Pages speculative:/ { speculative=$3 }
        END { if (p <= 0) exit 1; printf "%.0f", (free+inactive+speculative)*p }
      ')
      cpu_fields=$(printf '"cpu":%d%s' "$cpu_pct" "$cpu_details")
      boot_sec=$(sysctl -n kern.boottime | sed -n 's/.*{ sec = \([0-9]*\).*/\1/p')
      [ -n "$boot_sec" ]
      up_s=$(( $(date +%s) - boot_sec ))
      set -- $(sysctl -n vm.loadavg | tr -d '{}')
      l1=$1; l5=$2; l15=$3
      ;;
    Linux)
      # Use the same two /proc/stat reads for the total and, on demand, each
      # logical CPU. Guest time is already in user/nice. I/O wait is idle.
      cpu_sample() {
        awk '/^cpu([0-9]+)? / {
          if ($1 == "cpu" || ${perCore ? 1 : 0}) printf "%s %.0f %.0f\n", $1, $2+$3+$4+$5+$6+$7+$8+$9, $5+$6
          if ($1 != "cpu") cores++
          next
        }
        { exit }
        END { print "count", cores + 0 }' /proc/stat
      }
      cpu_fields=$( { cpu_sample; echo ---; sleep 0.2; cpu_sample; } | awk '
        $1 == "---" { second = 1; next }
        $1 == "count" { cores = $2; next }
        !second { total[$1] = $2; idle[$1] = $3; next }
        $1 in total {
          delta = $2 - total[$1]
          if (delta <= 0 && $1 != "cpu") next
          pct = delta > 0 ? 100 - int(($3 - idle[$1]) * 100 / delta) : 0
          pct = (pct < 0 ? 0 : (pct > 100 ? 100 : pct))
          if ($1 == "cpu") { used = pct; found = 1 }
          else by_core = by_core sprintf("%s{\"id\":%d,\"percent\":%d}", (n++ ? "," : ""), substr($1, 4), pct)
        }
        END {
          if (!found) exit 1
          printf "\"cpu\":%d", used
          if (cores > 0) printf ",\"cpuCores\":%d", cores
          if (n > 0) printf ",\"cpuByCore\":[%s]", by_core
        }')
      set -- $(awk '/MemTotal:/ {t=$2} /MemAvailable:/ {a=$2} END {printf "%.0f %.0f", t*1024, a*1024}' /proc/meminfo)
      mem_t=$1; mem_a=$2
      set -- $(cat /proc/uptime)
      up_s=$1
      set -- $(cat /proc/loadavg)
      l1=$1; l5=$2; l15=$3
      ;;
    *) printf '%s\n' 'Unsupported server operating system' >&2; exit 1 ;;
  esac
  [ "$mem_t" -gt 0 ]
  [ "$mem_a" -le "$mem_t" ] || mem_a=$mem_t
  mem_u=$(( mem_t - mem_a ))
  # POSIX df works on both hosts. Fixed-point output avoids shell arithmetic on
  # scientific notation for large disks/memory. No here-strings or temp files.
  set -- $(df -Pk / | awk 'NR==2 {printf "%.0f %.0f %.0f", $2*1024, $3*1024, $4*1024}')
  disk_t=$1; disk_u=$2; disk_a=$3
  [ "$disk_t" -gt 0 ]
  printf '{%s,"memTotal":%s,"memUsed":%s,"memAvail":%s,"diskTotal":%s,"diskUsed":%s,"diskAvail":%s,"uptime":"%s","load1":"%s","load5":"%s","load15":"%s"}\n' "$cpu_fields" "$mem_t" "$mem_u" "$mem_a" "$disk_t" "$disk_u" "$disk_a" "$up_s" "$l1" "$l5" "$l15"
)`;
}

export const SERVER_STATS_COMMAND = serverStatsCommand(false);
const ACTIVITY_STATS_COMMAND = serverStatsCommand(true);

export async function readServerStats(executor: CommandExecutor, options?: { perCore?: boolean }): Promise<ServerStats> {
  const command = options?.perCore ? ACTIVITY_STATS_COMMAND : SERVER_STATS_COMMAND;
  const stats = JSON.parse(await executor.exec(command, { timeout: 12_000 })) as Record<string, unknown>;
  for (const field of ["cpu", "memTotal", "memUsed", "memAvail", "diskTotal", "diskUsed", "diskAvail"]) {
    if (typeof stats[field] !== "number" || !Number.isFinite(stats[field]) || stats[field] < 0)
      throw new Error("Server returned incomplete resource measurements");
  }
  for (const field of ["uptime", "load1", "load5", "load15"]) {
    if (typeof stats[field] !== "string" || stats[field] === "" || !Number.isFinite(Number(stats[field])) || Number(stats[field]) < 0)
      throw new Error("Server returned incomplete resource measurements");
  }
  if ((stats.cpu as number) > 100 || (stats.memUsed as number) > (stats.memTotal as number) || (stats.diskUsed as number) > (stats.diskTotal as number))
    throw new Error("Server returned invalid resource measurements");
  return stats as unknown as ServerStats;
}
