import { reportCaughtError } from "@repo/core/diagnostics";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { writeCliInstall, type CliInstall } from "./cli-install";
import { CLI_DIR, ensureCliPayload, prunePayloads, type CliPayload } from "./cli-payload";
import { ensureNodeRuntime, runtimeBinding, supportsManagedRuntime, type NodeRuntime } from "./node-runtime";
import { OS_DIR } from "./paths";
import { atomicLink, atomicWrite, withUpdateLock } from "./update-files";

// The installers use these same launchers. Neither needs to parse shell input,
// JSON or a mutable second pointer to find the selected release's runtime.
export const LAUNCHER_SH = `#!/bin/sh
# Managed by OpenShip. Resolve current once so an update cannot mix two releases.
SELF="$0"
while [ -L "$SELF" ]; do
  _t="$(readlink "$SELF")"
  case "$_t" in /*) SELF="$_t" ;; *) SELF="$(dirname "$SELF")/$_t" ;; esac
done
HOME_DIR="$(cd "$(dirname "$SELF")/.." && pwd -P)" || exit 1
RELEASE="$(cd "$HOME_DIR/cli/current" && pwd -P)" || exit 1
if [ -f "$RELEASE/.runtime" ]; then
  IFS= read -r RUNTIME < "$RELEASE/.runtime" || exit 1
  if [ "$RUNTIME" = system ]; then NODE=node; else NODE="$HOME_DIR/runtime/$RUNTIME/bin/node"; fi
elif [ -x "$HOME_DIR/runtime/current/bin/node" ]; then
  # Pre-migration payloads have no binding. Allow their updater to finish.
  NODE="$HOME_DIR/runtime/current/bin/node"
else
  NODE=node
fi
exec "$NODE" "$RELEASE/dist/index.js" "$@"
`;
export const LAUNCHER_CMD = String.raw`@echo off
setlocal DisableDelayedExpansion
for %%I in ("%~dp0..") do set "HOME_DIR=%%~fI"
set "RELEASE=current"
if exist "%HOME_DIR%\cli\current.txt" set /p "RELEASE=" < "%HOME_DIR%\cli\current.txt"
set "RELEASE=%HOME_DIR%\cli\%RELEASE%"
set "RUNTIME=system"
if exist "%RELEASE%\.runtime" set /p "RUNTIME=" < "%RELEASE%\.runtime"
set "NODE=node"
if not exist "%RELEASE%\.runtime" if exist "%HOME_DIR%\runtime\current\node.exe" set "NODE=%HOME_DIR%\runtime\current\node.exe"
if not "%RUNTIME%"=="system" set "NODE=%HOME_DIR%\runtime\%RUNTIME%\node.exe"
"%NODE%" "%RELEASE%\dist\index.js" %*
exit /b %errorlevel%
`;

const windows = process.platform === "win32";
const launcher = join(OS_DIR, "bin", windows ? "openship.cmd" : "openship");
const script = windows ? LAUNCHER_CMD : LAUNCHER_SH;
const current = join(CLI_DIR, "current");
const selection = join(CLI_DIR, "current.txt");
const lock = join(CLI_DIR, ".update.pid");

function launcherIsCurrent() {
  return existsSync(launcher) && readFileSync(launcher, "utf8") === script;
}

function activeDir(): string | undefined {
  if (windows && existsSync(selection)) {
    const tag = readFileSync(selection, "utf8").trim();
    if (!/^v[\w.-]+$/.test(tag)) throw new Error("Invalid CLI release selection");
    return join(CLI_DIR, tag);
  }
  if (!existsSync(current)) return;
  const dir = realpathSync(current);
  if (dirname(dir) !== realpathSync(CLI_DIR)) throw new Error("Unexpected CLI release directory");
  return dir;
}

function verifyRelease(node: string, entry: string, tag: string) {
  // Probe the actual payload under the candidate runtime before changing any live file.
  const version = execFileSync(node, [entry, "--version"], {
    encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if ("v" + version !== tag) throw new Error("CLI payload version does not match " + tag);
}

function activate(payload: CliPayload, runtime: NodeRuntime) {
  const previous = activeDir();
  const binding = runtimeBinding(runtime);
  mkdirSync(dirname(launcher), { recursive: true });
  if (!launcherIsCurrent()) atomicWrite(launcher, script, 0o755);
  atomicWrite(join(payload.dir, ".runtime"), binding + "\n");
  // Only this single rename publishes a new pair. An in-place legacy repair
  // already points here, so writing .runtime above completes that switch.
  if (windows) atomicWrite(selection, basename(payload.dir) + "\n");
  else if (previous !== payload.dir) atomicLink(current, basename(payload.dir));

  writeCliInstall({ method: "tarball", tag: payload.tag, launcher, runtime: runtime.source });
  try {
    prunePayloads(basename(payload.dir), previous && basename(previous));
  } catch (error) {
    reportCaughtError(error, "cli/lib/cli-activation");
  }
}

/** Prepare both downloads under the install lock. Nothing switches on a failed fetch or probe. */
export async function installCliRelease(tag: string, log: (text: string) => void) {
  mkdirSync(CLI_DIR, { recursive: true });
  return withUpdateLock(lock, async () => {
    const runtime = await ensureNodeRuntime(log);
    const payload = await ensureCliPayload(tag, entry => verifyRelease(runtime.node, entry, tag));
    activate(payload, runtime);
    return { runtime: runtime.node, args: [payload.entry] };
  });
}

/**
 * Older updaters repoint cli/current with their own Node floor and then invoke
 * the new bundle with --apply-only. Upgrade that install before restarting the
 * service, including on a same-version retry after an interrupted handoff.
 */
export async function repairCliRuntime(install: CliInstall, tag: string, log: (text: string) => void) {
  const dir = activeDir();
  if (!dir || !existsSync(join(dir, ".extracted"))) return false;
  const binding = join(dir, ".runtime");
  if (existsSync(binding) && install.tag === tag && launcherIsCurrent() && supportsManagedRuntime(process.execPath)) {
    return false;
  }
  return withUpdateLock(lock, async () => {
    if (activeDir() !== dir) throw new Error("CLI release changed during update. Retry openship update.");
    const runtime = await ensureNodeRuntime(log);
    const entry = join(dir, "dist", "index.js");
    verifyRelease(runtime.node, entry, tag);
    activate({ tag, dir, entry }, runtime);
    return true;
  });
}
