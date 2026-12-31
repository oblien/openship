#!/bin/sh
# Docker cannot cancel an exec by closing its socket. Run this script with
# sh -c, using $0 for the mode, $1 for the shell or command, $2 for seconds.
set -f
mode=$0
seconds=$2

fail() {
  printf '%s\n' "$1" >&2
  exit 125
}

# /proc/PID/stat fields 5–8 are group, session, tty and foreground group.
# Strip through the last ')' because a process name may contain spaces or ')'.
# Only the session created for this Docker TTY belongs to this supervisor.
read_tty() {
  IFS= read -r stat < "/proc/$1/stat" || return 1
  # shellcheck disable=SC2086 # Split numeric fields, with globbing disabled.
  set -- ${stat##*) }
  [ "$4" = "$$" ] && [ "$5" != 0 ] && [ "$6" -gt 1 ] || return 1
  process_group=$3
  foreground=$6
}

foreground_job() {
  [ "$cancelled" = 0 ] && read_tty "$$" &&
    [ "$foreground" != "$$" ] && [ "$foreground" != "$child" ]
}

# Stop only leaves of the same foreground job. Let each parent reap its own
# children. PostgreSQL as PID 1 treats an adopted, signalled child as a crash.
stop_leaves() {
  [ "$cancelled" = 0 ] && [ "$2" -gt 0 ] || return
  if [ "$1" != "$child" ]; then
    read_tty "$1" && [ "$process_group" = "$job" ] && [ "$foreground" = "$job" ] || return
  fi
  children=
  # Linux exposes a space-separated list without a trailing newline.
  # Never mistake an unreadable list for a process with no children.
  [ -r "/proc/$1/task/$1/children" ] || return
  read -r children < "/proc/$1/task/$1/children" || :
  if [ -n "$children" ]; then
    for pid in $children; do stop_leaves "$pid" "$(($2 - 1))"; done
  elif [ "$1" != "$child" ]; then
    kill -KILL "$1"
  fi
}

expire_terminal() {
  if foreground_job; then
    job=$foreground
    kill -INT "-$job"
    sleep 1
    if foreground_job && [ "$foreground" = "$job" ]; then
      # Bound recursion on container-controlled process trees.
      stop_leaves "$child" 8
      sleep 1
    fi
  fi
  if [ "$cancelled" = 0 ]; then kill -KILL "$child"; fi
}

# On BusyBox, TERM can arrive before sleep has installed its signal handlers.
# Remember early cancellation and reap our own timer even when wait is interrupted.
cancel_timer() {
  cancelled=1
  if [ -n "$timer" ]; then kill -KILL "$timer"; fi
}

watch() {
  cancelled=0
  timer=
  trap cancel_timer TERM
  sleep "$seconds" &
  timer=$!
  if [ "$cancelled" = 1 ]; then cancel_timer; fi
  result=0
  wait "$timer" || result=$?
  if [ "$cancelled" = 1 ]; then
    wait "$timer"
    return
  fi
  timer=

  if [ "$mode" = openship-service-terminal ]; then
    expire_terminal
  elif [ "$result" = 0 ]; then
    # A one-shot command can run without a working sleep utility.
    kill -TERM "$target" || kill -TERM "$child"
  fi
}

case "$mode" in
  openship-service-terminal)
    command -v sleep >/dev/null || fail "Managed service terminals require sleep in the container"
    case $- in *m*) ;; *) fail "Managed service terminals require shell job control" ;; esac
    read_tty "$$" || fail "Managed service terminals require a Linux TTY with procfs"
    "$1" &
    child=$!
    ;;
  openship-exec)
    # A new session lets the deadline stop the entire one-shot command.
    if command -v setsid >/dev/null 2>&1; then
      setsid sh -c "$1" &
      child=$!
      target=-$child
    else
      sh -c "$1" &
      child=$!
      target=$child
    fi
    ;;
  *) fail "Unknown Docker exec mode" ;;
esac

# The timer must never hold a command's output pipe open.
watch </dev/null >/dev/null 2>&1 &
watcher=$!
if [ "$mode" = openship-service-terminal ]; then
  # A fresh job table makes the interactive shell job 1. Give it the TTY
  # so Ctrl+C interrupts the foreground command and the user gets a prompt.
  fg %1 >/dev/null 2>&1
else
  wait "$child" 2>/dev/null
fi
status=$?
kill -TERM "$watcher" 2>/dev/null
wait "$watcher" 2>/dev/null
exit "$status"
