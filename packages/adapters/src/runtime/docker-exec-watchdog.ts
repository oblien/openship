import { shellQuote } from "@repo/core";

// PostgreSQL as PID 1 can treat an adopted, signalled process as a crashed
// worker. Interrupt the terminal's foreground job first so its shell can
// collect it. Never signal a host PID, a container or a different session.
const EXPIRE_SERVICE_TERMINAL = `
    foreground_job() {
      [ "$__os_cancelled" = 0 ] &&
      read -r pid comm state parent group sid tty fg rest < "/proc/$$/stat" &&
      [ "$sid" = "$$" ] && [ "$tty" != 0 ] && [ "$fg" -gt 1 ] &&
      [ "$fg" != "$$" ] && [ "$fg" != "$__osc" ]
    }

    # If Ctrl+C was ignored, stop only leaves still in this foreground job.
    # Bound recursion on container-controlled process trees.
    stop_leaves() {
      [ "$2" -gt 0 ] && [ "$__os_cancelled" = 0 ] || return
      if [ "$1" != "$__osc" ]; then
        read -r pid comm state parent group sid tty current rest < "/proc/$1/stat" &&
          [ "$sid" = "$$" ] && [ "$group" = "$fg" ] && [ "$current" = "$fg" ] || return
      fi
      children=
      read -r children < "/proc/$1/task/$1/children" || :
      if [ -n "$children" ]; then
        for child in $children; do stop_leaves "$child" "$(($2-1))"; done
      elif [ "$1" != "$__osc" ]; then
        kill -KILL "$1"
      fi
    }

    __oss=
    if foreground_job; then
      kill -INT "-$fg"
      sleep 1
      if foreground_job; then
        stop_leaves "$__osc" 8
        sleep 1
      fi
    fi
    if [ "$__os_cancelled" = 0 ]; then kill -KILL "$__osc"; fi`;

/** Wait for our child ($__osc) and cancel and reap its timer on early exit.
 * Keep timer descriptors off the exec stream so they cannot hold it open. */
function waitForExecChild(kind: "command" | "terminal"): string {
  const terminal = kind === "terminal";
  return [
    "{",
    "  __oss=; __os_cancelled=0",
    // Record early cancellation so a signal before sleep's PID assignment is safe.
    // On BusyBox, TERM can leave wait blocked until the deadline even
    // after the command exits. Cancel our own sleep with KILL instead.
    '  trap \'__os_cancelled=1; if [ -n "$__oss" ]; then kill -KILL "$__oss" 2>/dev/null; fi\' TERM',
    terminal ? '  sleep "$1" &' : '  sleep "$2" &',
    "  __oss=$!",
    '  if [ "$__os_cancelled" = 1 ]; then kill -KILL "$__oss" 2>/dev/null; fi',
    "  __os_result=0",
    '  wait "$__oss" 2>/dev/null || __os_result=$?',
    '  if [ "$__os_cancelled" = 0 ]; then',
    // A managed shell must exit even if sleep failed. A one-shot command
    // can run to completion when the image has no usable timer.
    terminal
      ? EXPIRE_SERVICE_TERMINAL
      : '    if [ "$__os_result" = 0 ]; then kill -TERM "$__ost" 2>/dev/null || kill -TERM "$__osc" 2>/dev/null; fi',
    "  fi",
    // A signal can interrupt wait before sleep exits; reap it before this shell exits.
    '  if [ -n "$__oss" ]; then wait "$__oss" 2>/dev/null; fi',
    "} >/dev/null 2>&1 &",
    "__osw=$!",
    terminal ? "fg %1 >/dev/null 2>&1" : "wait $__osc 2>/dev/null",
    "__osr=$?",
    "kill -TERM $__osw 2>/dev/null",
    // Reap the terminated watchdog before exiting. PostgreSQL as PID 1 adopts
    // an unreaped child and treats its SIGTERM exit as a crashed server process.
    "wait $__osw 2>/dev/null",
    "exit $__osr",
  ].join("\n");
}

/**
 * Watchdog wrapper so the CONTAINER enforces the deadline, not just our end of
 * the socket.
 *
 * There is no Docker API to kill a running exec (moby#9098): destroying the local
 * stream leaves the process running inside the container, so a prepare step that
 * retries 5× used to leave 5 live `sh` processes behind. Here the wrapper shell
 * arms a `sleep`+`kill` against its own child and reports the child's status, so
 * a timeout ends the remote process too.
 *
 * Three details are load-bearing:
 *  - the command is a POSITIONAL ARGUMENT (`$1`), never spliced into this script,
 *    so `sh -c <command>` semantics stay byte-identical to the unwrapped call and
 *    there is no new quoting surface;
 *  - the watchdog's fds go to /dev/null. A backgrounded `sleep` holding a copy of
 *    the exec's stdout pipe keeps that pipe from reaching EOF, which would make
 *    every fast command block for the whole timeout instead of returning at once;
 *  - `setsid` gives the command its own PROCESS GROUP so the deadline can signal
 *    the whole tree. `$!` only ever names the intermediate `sh`, and TERMing that
 *    alone reparents the actual command to PID 1 — still running, still holding
 *    the exec's stdout, which is the exact orphan this wrapper exists to prevent.
 *    Alpine's busybox `ash` hid the bug by exec-optimizing the inner shell away;
 *    on any Debian/Ubuntu-based image (dash AND bash 5) it leaked every time.
 *    `set -m` is not an alternative: dash and busybox refuse monitor mode with
 *    "can't access tty", and bash makes it work but prints job-status noise onto
 *    the command's stderr.
 *
 * Only a successful timer wait can trigger a timeout. If `sleep` is missing,
 * the command still runs. Probe `setsid` so images without it retain the
 * single-child timeout behavior.
 */
const IN_CONTAINER_EXEC_WATCHDOG = [
  "if command -v setsid >/dev/null 2>&1; then",
  '  setsid sh -c "$1" &',
  "  __osc=$!",
  // New session ⇒ pgid == pid, so the negative pid addresses the whole tree.
  "  __ost=-$__osc",
  "else",
  '  sh -c "$1" &',
  "  __osc=$!",
  // No group of its own here: a negative pid would hit OUR group, i.e. this
  // wrapper and the exec itself.
  "  __ost=$__osc",
  "fi",
  waitForExecChild("command"),
].join("\n");

// Start a fresh job table after the login profile, which can spawn its own
// jobs. The first job is then always our shell. Bringing it to the foreground
// keeps Ctrl+C working without detaching the shell from its controlling TTY.
const SERVICE_TERMINAL_WATCHDOG = [
  'case $- in *m*) ;; *) echo "Managed service terminal requires shell job control" >&2; exit 125 ;; esac',
  'if [ ! -r "/proc/$$/stat" ]; then echo "Managed service terminal requires procfs" >&2; exit 125; fi',
  '"$2" &',
  "__osc=$!",
  waitForExecChild("terminal"),
].join("\n");

/** Docker can keep a TTY exec alive after the controller and its timers vanish.
 * Keep the deadline inside this exec. No host PID lookup or container signal.
 * We reuse the timer from one-shot execs on every image. The shell
 * must keep its controlling TTY, so never use setsid for this child. */
export function serviceShellCommand(hardCapMs?: number): string[] {
  const shell = "$(command -v bash || echo /bin/sh)";
  if (hardCapMs === undefined) return ["/bin/sh", "-lc", "exec " + shell];
  if (!Number.isSafeInteger(hardCapMs) || hardCapMs <= 0)
    throw new Error("Invalid service terminal lifetime");
  return [
    "/bin/sh",
    "-lc",
    [
      "shell=" + shell,
      "if ! command -v sleep >/dev/null 2>&1; then",
      '  echo "Managed service terminals require sleep in the container" >&2',
      "  exit 125",
      "fi",
      `exec /bin/sh -mc ${shellQuote(SERVICE_TERMINAL_WATCHDOG)} "$0" "$1" "$shell"`,
    ].join("\n"),
    "openship-service-terminal",
    String(Math.ceil(hardCapMs / 1000)),
  ];
}

/** argv for a one-shot in-container exec that kills itself after `timeoutMs`. */
export function buildInContainerExecCmd(command: string, timeoutMs: number): string[] {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return ["sh", "-c", IN_CONTAINER_EXEC_WATCHDOG, "openship-exec", command, String(seconds)];
}
