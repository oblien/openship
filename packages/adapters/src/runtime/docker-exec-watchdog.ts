import { DOCKER_EXEC_WATCHDOG } from "./docker-exec-watchdog.generated";

const preferredShell = "$(command -v bash || echo /bin/sh)";

/** Use a fresh job table after the login profile has run. The supervisor,
 * shell and deadline are separate arguments, independent of shell quoting. */
export function serviceShellCommand(hardCapMs?: number): string[] {
  if (hardCapMs === undefined) return ["/bin/sh", "-lc", "exec " + preferredShell];
  if (!Number.isSafeInteger(hardCapMs) || hardCapMs <= 0)
    throw new Error("Invalid service terminal lifetime");
  return [
    "/bin/sh",
    "-lc",
    `exec /bin/sh -mc "$1" "$0" "${preferredShell}" "$2"`,
    "openship-service-terminal",
    DOCKER_EXEC_WATCHDOG,
    String(Math.ceil(hardCapMs / 1000)),
  ];
}

/** Keep arbitrary one-shot commands out of the supervisor's shell source. */
export function buildInContainerExecCmd(command: string, timeoutMs: number): string[] {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return ["sh", "-c", DOCKER_EXEC_WATCHDOG, "openship-exec", command, String(seconds)];
}
