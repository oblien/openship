import { observedAllSettled, reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createReadStream } from "node:fs";
import { once } from "node:events";
import { mkdtemp, rm as fsRm, stat, unlink } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Duplex } from "node:stream";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";

import { TRANSFER_EXCLUDES, formatBytes, safeErrorMessage } from "@repo/core";

import { prepareSourceTarArgs } from "../archive";
import type {
  CommandExecutor,
  LogEntry,
  ShellOptions,
  ShellSession,
  SshConfig,
} from "../types";
import { logEntry, sq } from "./local-shell";
import { canUseRemoteRsync, extractRemoteArchive, packLocalArchive, uploadFileWithRsync } from "./remote-transfer";
import {
  buildBaseSshArgs,
  makeControlPath,
  sshChildEnv,
  sshTarget,
  supportsSshMultiplexing,
} from "./system-ssh";
import { attachDialStdioDiagnostics, DOCKER_DIAL_STDIO_COMMAND } from "./ssh-client";
import { openSystemSshReverseTunnel } from "./reverse-tunnel";
import { commandForError, SshDisconnectedError } from "./errors";

const execFileAsync = promisify(execFile);

/** `dirname` for a path on the TARGET Linux box — always POSIX, never the control
 *  plane's native separators. The plain `join` is the other namespace: LOCAL
 *  staging paths under tmpdir. See SshExecutor for what a leaked backslash costs. */
const remoteDirname = posix.dirname;

function abortError(operation: string, signal: AbortSignal): Error {
  const reason = signal.reason;
  const suffix = reason instanceof Error && reason.message ? `: ${reason.message}` : "";
  const error = new Error(`SSH ${operation} cancelled${suffix}`);
  error.name = "AbortError";
  return error;
}

/** Clamp a PTY window dimension to a sane range (mirrors SshExecutor). */
function clampWindow(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Map a raw `ssh` failure to an Error message. SSH-level failures exit 255; we
 * tag genuine auth failures with the phrase `isSshAuthError` (errors.ts) looks
 * for, so test-connection still reports "Authentication failed" cleanly.
 */
function describeSshFailure(stderr: string, fallback: string): Error {
  const text = stderr.trim() || fallback;
  if (/permission denied|authentication failed|too many authentication failures/i.test(text)) {
    return new Error(`All configured authentication methods failed: ${text}`);
  }
  return new Error(text);
}

/**
 * Runs commands on a remote server via the OS `ssh` binary.
 *
 * Used for "agent" auth, where only the real OpenSSH client reliably resolves
 * the agent / `~/.ssh/config` / default keys / macOS keychain (the same thing
 * that makes `ssh root@host` work). Everything — exec, file ops, transfer,
 * port-forward, Docker socket-forward, the interactive shell — shares an
 * authenticated OpenSSH ControlMaster connection on Unix. Windows opens one
 * process per operation. Password/key auth keep using the in-process `ssh2`
 * SshExecutor.
 */
export class SystemSshExecutor implements CommandExecutor {
  readonly persistentConnection = supportsSshMultiplexing();
  private readonly config: SshConfig;
  private readonly abortScope = new AsyncLocalStorage<AbortSignal>();
  private readonly controlPath = makeControlPath();
  /** Resolves once the ControlMaster connection is established. */
  private masterPromise: Promise<void> | null = null;
  /** Remote-socket → local-forward-socket, one StreamLocal forward per target. */
  private socketForwards = new Map<string, Promise<string>>();
  private readonly localSockets = new Set<string>();
  private readonly disconnectListeners = new Set<(err: Error) => void>();
  private disposed = false;
  private readonly children = new Set<ChildProcess>();
  private readonly reverseTunnels = new Set<() => Promise<void>>();

  /** Prefix applied to every remote command - keeps dpkg non-interactive. */
  private static readonly ENV_PREFIX =
    "export DEBIAN_FRONTEND=noninteractive DPKG_FORCE=confnew && ";

  constructor(config: SshConfig) {
    if (!config.host) {
      throw new Error("System SSH executor requires a host.");
    }
    this.config = config;
  }

  runWithAbortSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError("operation", signal));
    return this.abortScope.run(signal, async () => {
      this.throwIfAborted("operation");
      return fn();
    });
  }

  private operationSignal(): AbortSignal | undefined {
    return this.abortScope.getStore();
  }

  private resolvedSignal(explicit?: AbortSignal): AbortSignal | undefined {
    const ambient = this.operationSignal();
    if (!explicit || explicit === ambient) return ambient ?? explicit;
    if (!ambient) return explicit;
    return AbortSignal.any([explicit, ambient]);
  }

  private throwIfAborted(operation: string, signal = this.operationSignal()): void {
    if (signal?.aborted) throw abortError(operation, signal);
  }

  private baseArgs(): string[] {
    return buildBaseSshArgs(this.config, this.controlPath);
  }

  private track<T extends ChildProcess>(child: T): T {
    this.children.add(child);
    child.once("close", () => this.children.delete(child));
    if (this.disposed) child.kill();
    return child;
  }

  onDisconnect(cb: (err: Error) => void): () => void {
    this.disconnectListeners.add(cb);
    return () => {
      this.disconnectListeners.delete(cb);
    };
  }

  /**
   * On an SSH-level failure (exit 255 — which OpenSSH uses for ANY ssh-level
   * error: a dropped transport AND an auth failure alike, with no granular
   * code to tell them apart), authoritatively probe the ControlMaster with
   * `ssh -O check` instead of guessing from locale/version-dependent stderr.
   * Only a genuinely-dead master counts as a disconnect: we null it so the
   * next op reopens, and notify subscribers so the manager can react.
   */
  private async maybeSignalDisconnect(code: number): Promise<void> {
    if (code !== 255 || this.disposed) return;
    if (!supportsSshMultiplexing()) {
      for (const cb of this.disconnectListeners) {
        try { cb(new SshDisconnectedError("SSH connection closed")); } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
        }
      }
      return;
    }
    // Already torn down by an earlier signal for this master — debounce.
    if (!this.masterPromise) return;
    if (await this.isMasterAlive()) return; // alive => this 255 was auth/command, not a drop
    this.masterPromise = null;
    const err = new SshDisconnectedError("SSH master connection lost");
    for (const cb of [...this.disconnectListeners]) {
      try { cb(err); } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor"); /* listener bug must not break disconnect handling */ }
    }
  }

  /** Authoritative ControlMaster liveness check: `ssh -O check` exits 0
   *  ("Master running") when the multiplex socket is alive, non-zero when it's
   *  missing/dead. Immune to stderr locale/version drift. */
  private async isMasterAlive(): Promise<boolean> {
    try {
      await execFileAsync("ssh", [...this.baseArgs(), "-O", "check", sshTarget(this.config)], {
        timeout: 5_000,
        env: sshChildEnv(this.config),
      });
      return true;
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      return false;
    }
  }

  /** Open (once) the multiplexed master connection. Authenticates here. */
  private async ensureMaster(): Promise<void> {
    if (this.disposed) throw new Error("SSH executor has been disposed.");
    // Windows OpenSSH cannot reliably use Unix ControlMaster sockets. Each
    // operation keeps its own process and carries the same saved transport.
    if (!supportsSshMultiplexing()) return;
    if (this.masterPromise) return this.masterPromise;
    this.masterPromise = (async () => {
      try {
        // -f backgrounds after auth, -N runs no command: the foreground
        // process exits 0 once the master socket is live, non-zero on
        // auth/connection failure (with the reason on stderr).
        await execFileAsync("ssh", [...this.baseArgs(), "-fN", sshTarget(this.config)], {
          timeout: 30_000,
          env: sshChildEnv(this.config),
        });
      } catch (err) {
        observeCaughtError(err, "adapters/system/system-ssh-executor");
        this.masterPromise = null; // allow a later retry
        const e = err as { stderr?: string };
        throw describeSshFailure(e.stderr ?? "", safeErrorMessage(err));
      }
    })();
    return this.masterPromise;
  }

  /**
   * Open a reverse tunnel over the ControlMaster: the remote binds an ephemeral
   * 127.0.0.1 port whose connections arrive here as duplex streams. The
   * system-ssh counterpart to `SshExecutor.reverseForward` (ssh2) — same shape,
   * so `CommandExecutor.reverseForward` consumers (the git-credential relay,
   * future callers) work over agent auth too. Delegates to the generic
   * `openSystemSshReverseTunnel`.
   */
  async reverseForward(
    onConnection: (stream: Duplex) => void,
  ): Promise<{ port: number; close: () => Promise<void> }> {
    await this.ensureMaster(); // `-O forward` needs a live master
    const tunnel = await openSystemSshReverseTunnel({
      baseArgs: this.baseArgs(),
      target: sshTarget(this.config),
      env: sshChildEnv(this.config),
      onConnection,
      multiplex: supportsSshMultiplexing(),
    });
    const close = async () => {
      this.reverseTunnels.delete(close);
      await tunnel.close();
    };
    if (this.disposed) {
      await close();
      throw new Error("SSH executor has been disposed.");
    }
    this.reverseTunnels.add(close);
    return { port: tunnel.port, close };
  }

  /** Run a remote command, resolving with stdout/stderr/exit code (never rejects on non-zero). */
  private async runSsh(
    remoteCommand: string,
    opts?: { timeout?: number; input?: string },
  ): Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }> {
    const signal = this.operationSignal();
    this.throwIfAborted("command", signal);
    await this.ensureMaster();
    this.throwIfAborted("command", signal);
    return new Promise((resolve, reject) => {
      const child = this.track(spawn("ssh", [...this.baseArgs(), sshTarget(this.config), remoteCommand], {
        env: sshChildEnv(this.config),
        stdio: ["pipe", "pipe", "pipe"],
      }));
      child.stdin.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor"); });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (act: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        act();
      };
      const onAbort = () => {
        try { child.kill("SIGKILL"); } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (opts?.timeout) {
        timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeout);
        timer.unref?.();
      }

      child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
      child.on("error", (e) => { observeCaughtError(e, "adapters/system/system-ssh-executor");
        finish(() => reject(new Error(`ssh failed to start: ${e.message}`)));
      });
      child.on("close", (code) => {
        const c = code ?? 1;
        void this.maybeSignalDisconnect(c).catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
        });
        finish(() => {
          if (signal?.aborted) reject(abortError("command", signal));
          else resolve({ stdout, stderr, code: c, timedOut });
        });
      });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      if (opts?.input !== undefined) {
        child.stdin.write(opts.input);
      }
      // Always close stdin so the remote command sees EOF and never blocks
      // waiting on input it won't get.
      child.stdin.end();
    });
  }

  async exec(command: string, opts?: { timeout?: number }): Promise<string> {
    const timeout = opts?.timeout ?? 30_000;
    const res = await this.runSsh(SystemSshExecutor.ENV_PREFIX + command, { timeout });
    if (res.timedOut) {
      throw new DOMException(
        `Command timed out after ${timeout}ms: ${commandForError(command)}`,
        "TimeoutError",
      );
    }
    if (res.code !== 0) {
      // 255 is an SSH-level failure (auth/connection); map auth specially so
      // it surfaces as a clean credentials error.
      if (res.code === 255) throw describeSshFailure(res.stderr, `Exit code ${res.code}`);
      throw new Error(res.stderr.trim() || `Exit code ${res.code}`);
    }
    return res.stdout.trim();
  }

  async streamExec(
    command: string,
    onLog: (log: LogEntry) => void,
    opts?: { signal?: AbortSignal },
  ): Promise<{ code: number; output: string }> {
    await this.ensureMaster();
    const signal = this.resolvedSignal(opts?.signal);
    if (signal?.aborted) return { code: 0, output: "" };
    return new Promise((resolve) => {
      const child = this.track(spawn(
        "ssh",
        [...this.baseArgs(), sshTarget(this.config), SystemSshExecutor.ENV_PREFIX + command],
        { env: sshChildEnv(this.config), stdio: ["ignore", "pipe", "pipe"] },
      ));

      // Abort = kill the ssh client, which tears the channel down. Resolve with
      // code 0 like SshExecutor does: an abort is the caller's own decision, not
      // a transport failure, and callers that care (a cancelled build) re-check
      // `signal.aborted` themselves. Without this the signal was ignored outright
      // and a cancelled remote build streamed to completion.
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      // Raw passthrough (see LocalExecutor.streamExec): forward the untouched
      // byte stream as rawData so the client's xterm renders "\r"/ANSI natively
      // — remote builds get in-place progress repaints too, not new lines.
      const chunks: string[] = [];

      const onChunk = (chunk: Buffer, level: LogEntry["level"]) => {
        const text = chunk.toString();
        if (!text) return;
        chunks.push(text);
        onLog(logEntry(text, level, chunk.toString("base64")));
      };

      child.stdout.on("data", (chunk: Buffer) => onChunk(chunk, "info"));
      child.stderr.on("data", (chunk: Buffer) => onChunk(chunk, "warn"));
      child.on("error", (err) => { observeCaughtError(err, "adapters/system/system-ssh-executor");
        signal?.removeEventListener("abort", onAbort);
        onLog(logEntry(`Process error: ${err.message}`, "error"));
        resolve({ code: 1, output: err.message });
      });
      child.on("close", (code) => {
        signal?.removeEventListener("abort", onAbort);
        const c = aborted ? 0 : (code ?? 1);
        void this.maybeSignalDisconnect(c).catch((diagnosticFailure) => {
          observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
        });
        resolve({ code: c, output: chunks.join("") });
      });
    });
  }

  async writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void> {
    const target = sq(path);
    // Truncate first, tighten next, stream last. For an existing permissive file
    // this means there may briefly be an empty file at the old mode, but secret
    // bytes are not sent until chmod has succeeded.
    const prepare =
      opts?.mode === undefined
        ? `cat > ${target}`
        : `: > ${target} && chmod ${opts.mode.toString(8)} ${target} && cat > ${target}`;
    const remoteCommand = `mkdir -p ${sq(remoteDirname(path))} && ${prepare}`;
    const res = await this.runSsh(remoteCommand, { input: content });
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Failed to write ${path} (exit ${res.code})`);
    }
  }

  async rename(from: string, to: string): Promise<void> {
    await this.exec(`mv ${sq(from)} ${sq(to)}`);
  }

  async readFile(path: string): Promise<string> {
    const res = await this.runSsh(`cat ${sq(path)}`);
    if (res.code !== 0) {
      throw new Error(res.stderr.trim() || `Failed to read ${path} (exit ${res.code})`);
    }
    return res.stdout; // unlike exec(), preserve exact bytes/newlines
  }

  async exists(path: string): Promise<boolean> {
    const res = await this.runSsh(`test -e ${sq(path)}`);
    return res.code === 0;
  }

  async mkdir(path: string, opts?: { mode?: number }): Promise<void> {
    await this.exec(`mkdir -p ${opts?.mode === undefined ? "" : `-m ${opts.mode.toString(8)} `}${sq(path)}`);
  }

  async rm(path: string): Promise<void> {
    try {
      await this.exec(`rm -rf ${sq(path)}`);
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      // Already gone
    }
  }

  /** Pipe a local command's stdout into a remote command's stdin over ssh. */
  private async pipeLocal(
    localFile: string,
    remoteCmd: string,
    onLog?: (log: LogEntry) => void,
    onBytes?: (bytes: number) => void,
  ): Promise<{ code: number }> {
    await this.ensureMaster();
    return new Promise((resolve, reject) => {
      const remote = this.track(spawn("ssh", [...this.baseArgs(), sshTarget(this.config), remoteCmd], {
        env: sshChildEnv(this.config),
        stdio: ["pipe", "pipe", "pipe"],
      }));
      const local = createReadStream(localFile);

      if (onBytes) {
        local.on("data", (chunk) => onBytes(Buffer.byteLength(chunk)));
      }
      local.pipe(remote.stdin);
      remote.stdin.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor"); });

      remote.stderr.on("data", (d: Buffer) => {
        const text = d.toString().trim();
        if (text) onLog?.(logEntry(`remote stderr: ${text}`, "warn"));
      });

      local.on("error", (e) => { observeCaughtError(e, "adapters/system/system-ssh-executor");  remote.kill(); reject(e); });
      remote.on("error", (e) => { observeCaughtError(e, "adapters/system/system-ssh-executor"); return reject(new Error(`ssh failed to start: ${e.message}`)); });
      remote.on("close", (code) => { local.destroy(); resolve({ code: code ?? 1 }); });
    });
  }

  async transferIn(
    localPath: string,
    remotePath: string,
    onLog?: (log: LogEntry) => void,
    options?: { excludes?: string[]; includes?: string[]; alsoInclude?: string[] },
  ): Promise<void> {
    // Pack the tree into ONE archive, upload that single file, verify + extract.
    // rsync (fast + resumable) over the agent-authenticated OpenSSH client when
    // available; otherwise stream the file over the existing ControlMaster.
    const deps = { config: this.config, hasRemoteCommand: (c: string) => this.hasRemoteCommand(c) };
    const excludes = options?.excludes ?? [...TRANSFER_EXCLUDES];
    const { args: tarArgs, cleanup: cleanupTarList } = await prepareSourceTarArgs(localPath, {
      excludes,
      includes: options?.includes,
      alsoInclude: options?.alsoInclude,
    });
    const tmpLocalDir = await mkdtemp(join(tmpdir(), "openship-xfer-"));
    const localArchive = join(tmpLocalDir, "context.tar.gz");
    // Sibling of the destination dir so it lands on the same filesystem.
    const remoteArchive = `${remotePath}.openship-xfer.tar.gz`;

    try {
      onLog?.(logEntry("Packing source into a single archive..."));
      await packLocalArchive(tarArgs, localArchive);
      const totalBytes = (await stat(localArchive)).size;
      await this.exec(`mkdir -p ${sq(remoteDirname(remoteArchive))}`);

      const rsync = await canUseRemoteRsync(deps);
      if (rsync.ok) {
        onLog?.(logEntry(`Uploading ${formatBytes(totalBytes)} archive via rsync (resumable)...`));
        await uploadFileWithRsync(localArchive, remoteArchive, deps, onLog);
      } else {
        // No rsync → stream over the master. The `cat >` truncates, so this
        // restarts (not resumes) on failure; bounded retry.
        onLog?.(
          logEntry(`Uploading ${formatBytes(totalBytes)} archive over the SSH connection — ${rsync.reason}.`),
        );
        await this.streamArchiveWithRetry(localArchive, remoteArchive, onLog);
      }

      await extractRemoteArchive((command) => this.exec(command), remoteArchive, remotePath, totalBytes, onLog);
    } finally {
      await cleanupTarList().catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      });
      await fsRm(tmpLocalDir, { recursive: true, force: true }).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      });
    }
  }

  /** Stream a single local file over the ControlMaster, retrying from 0 on
   *  failure (the `cat >` truncates, so there is no partial to resume). */
  private async streamArchiveWithRetry(
    localArchive: string,
    remoteArchive: string,
    onLog?: (log: LogEntry) => void,
  ): Promise<void> {
    const MAX_ATTEMPTS = 3;
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) onLog?.(logEntry(`Retrying upload (attempt ${attempt}/${MAX_ATTEMPTS})...`, "warn"));
      try {
        const { code } = await this.pipeLocal(localArchive, `cat > ${sq(remoteArchive)}`, onLog);
        if (code === 0) return;
        lastErr = new Error(`archive upload failed (exit ${code})`);
      } catch (err) {
        observeCaughtError(err, "adapters/system/system-ssh-executor");
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr ?? new Error("archive upload failed");
  }

  private async hasRemoteCommand(command: string): Promise<boolean> {
    try {
      const out = await this.exec(`command -v ${command} >/dev/null 2>&1 && echo ok`, { timeout: 5_000 });
      return out.trim() === "ok";
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      return false;
    }
  }

  async forwardPort(remoteHost: string, remotePort: number): Promise<Duplex> {
    await this.ensureMaster();
    // -W wires this ssh process's stdio straight to remoteHost:remotePort
    // through the master. The child's stdin/stdout become the byte tunnel.
    const child = this.track(spawn(
      "ssh",
      [...this.baseArgs(), "-W", `${remoteHost}:${remotePort}`, sshTarget(this.config)],
      { env: sshChildEnv(this.config), stdio: ["pipe", "pipe", "ignore"] },
    ));
    const duplex = Duplex.from({ writable: child.stdin, readable: child.stdout });
    duplex.on("close", () => { try { child.kill(); } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor"); /* already gone */ } });
    child.on("exit", () => { duplex.destroy(); });
    child.on("error", (e) => { observeCaughtError(e, "adapters/system/system-ssh-executor");  duplex.destroy(e); });
    return duplex;
  }

  /** Ensure a StreamLocal forward (local unix socket → remote socket) on the master. */
  private async ensureSocketForward(remoteSocket: string): Promise<string> {
    let pending = this.socketForwards.get(remoteSocket);
    if (!pending) {
      pending = (async () => {
        await this.ensureMaster();
        const localSocket = `/tmp/openship-fwd-${process.pid}-${randomBytes(6).toString("hex")}.sock`;
        await execFileAsync(
          "ssh",
          [...this.baseArgs(), "-O", "forward", "-L", `${localSocket}:${remoteSocket}`, sshTarget(this.config)],
          { timeout: 15_000, env: sshChildEnv(this.config) },
        );
        this.localSockets.add(localSocket);
        return localSocket;
      })();
      // Don't cache a failed forward — evict so the next call re-establishes it.
      pending.catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
        if (this.socketForwards.get(remoteSocket) === pending) {
          this.socketForwards.delete(remoteSocket);
        }
      });
      this.socketForwards.set(remoteSocket, pending);
    }
    return pending;
  }

  async forwardUnixSocket(socketPath: string): Promise<Duplex> {
    if (!supportsSshMultiplexing()) {
      throw new Error("Windows OpenSSH uses Docker's SSH command transport instead of Unix socket forwarding.");
    }
    const attempt = async (): Promise<Duplex> => {
      const localSocket = await this.ensureSocketForward(socketPath);
      const sock = netConnect(localSocket);
      await once(sock, "connect");
      return sock;
    };
    try {
      return await attempt();
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      // Master/forward may have lapsed — re-establish once.
      this.socketForwards.delete(socketPath);
      return attempt();
    }
  }

  /** Docker's byte protocol over the same OpenSSH route as commands/terminals. */
  async openDockerDialStdio(): Promise<Duplex> {
    await this.ensureMaster();
    const child = this.track(spawn("ssh", [...this.baseArgs(), sshTarget(this.config), DOCKER_DIAL_STDIO_COMMAND], {
      env: sshChildEnv(this.config), stdio: ["pipe", "pipe", "pipe"],
    }));
    const stream = Object.assign(Duplex.from({ writable: child.stdin, readable: child.stdout }), { stderr: child.stderr });
    attachDialStdioDiagnostics(stream);
    child.once("error", (error) => { observeCaughtError(error, "adapters/system/system-ssh-executor"); return stream.destroy(error); });
    child.once("exit", (code, signal) => stream.emit("exit", code, signal));
    stream.once("close", () => { if (child.exitCode === null) child.kill(); });
    return stream;
  }

  /**
   * Run a best-effort, fire-and-forget control command on the remote over the
   * existing master (no output captured, errors swallowed). Used for PTY
   * resize and marker cleanup.
   */
  private fireAndForget(command: string): void {
    try {
      this.track(spawn("ssh", [...this.baseArgs(), sshTarget(this.config), command], {
        env: sshChildEnv(this.config),
        stdio: "ignore",
      })).on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor");  /* best-effort */ });
    } catch (diagnosticFailure) {
      observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor"); /* best-effort */ }
  }

  async openShell(opts?: ShellOptions): Promise<ShellSession> {
    await this.ensureMaster();

    const cols = clampWindow(opts?.cols, 80, 1, 1000);
    const rows = clampWindow(opts?.rows, 24, 1, 500);
    const term = opts?.term || "xterm-256color";

    // Under bun we can't allocate a LOCAL pty (node-pty's forkpty doesn't run
    // there), so the REMOTE owns the tty: `-tt` forces sshd to allocate a PTY
    // even though our local stdio are plain pipes. `stty sane` gives the shell
    // a clean cooked-mode baseline, we set the initial size, and stash the pty
    // device path so setWindow() can resize that exact pty over the master.
    const ptyMarker = `/tmp/openship-pty-${process.pid}-${randomBytes(6).toString("hex")}`;
    const remoteInit =
      `tty > ${ptyMarker} 2>/dev/null; ` +
      `stty sane 2>/dev/null; stty cols ${cols} rows ${rows} 2>/dev/null; ` +
      `exec "\${SHELL:-/bin/sh}" -l`;

    // TERM must be forwarded explicitly: ssh derives the remote terminal type
    // from our $TERM, and a GUI-launched API process often has none. A
    // missing/wrong TERM breaks zsh/zle cursor math (mis-placed prompts) —
    // this mirrors what the ssh2 path passed via client.shell({ term }).
    const env = { ...sshChildEnv(this.config), TERM: term };

    const child = this.track(spawn("ssh", [...this.baseArgs(), "-tt", sshTarget(this.config), remoteInit], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }));

    // Writing to a dead shell or reading a closed pipe must not throw an
    // unhandled 'error' that takes down the API.
    child.stdin.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor"); });
    child.stdout.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor"); });
    child.stderr.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor"); });

    const closeListeners: Array<(code: number | null, signal?: string) => void> = [];
    let closed = false;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingSize: { c: number; r: number } | null = null;

    const fireClose = (code: number | null, signal?: string) => {
      if (closed) return;
      closed = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      this.fireAndForget(`rm -f ${ptyMarker}`); // best-effort marker cleanup
      for (const cb of closeListeners) {
        try { cb(code, signal); } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor"); /* listener bug shouldn't break cleanup */ }
      }
    };
    child.on("exit", (code, signal) => fireClose(code, signal ?? undefined));
    child.on("error", (eventDiagnosticError) => { observeCaughtError(eventDiagnosticError, "adapters/system/system-ssh-executor"); return fireClose(null); });

    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      setWindow: (c: number, r: number) => {
        // Coalesce rapid resizes (window drag) into a single stty over the
        // master. The marker may not exist yet on the very first resize, so
        // the remote loop retries briefly. GNU stty uses -F, BSD -f (remote
        // deploy targets are Linux).
        pendingSize = { c: clampWindow(c, 80, 1, 1000), r: clampWindow(r, 24, 1, 500) };
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          const size = pendingSize;
          pendingSize = null;
          if (!size || closed) return;
          this.fireAndForget(
            `for i in 1 2 3 4 5 6; do P=$(cat ${ptyMarker} 2>/dev/null); ` +
            `if [ -n "$P" ]; then stty -F "$P" cols ${size.c} rows ${size.r} 2>/dev/null || ` +
            `stty -f "$P" cols ${size.c} rows ${size.r} 2>/dev/null; break; fi; sleep 0.2; done`,
          );
        }, 60);
        resizeTimer.unref?.();
      },
      close: (_signal?: string) => {
        if (resizeTimer) clearTimeout(resizeTimer);
        try { child.kill(); } catch (diagnosticFailure) {
          observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor"); /* already gone */ }
      },
      onClose: (cb) => { closeListeners.push(cb); },
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const child of this.children) child.kill();
    this.children.clear();
    await observedAllSettled([...this.reverseTunnels].map(close => close()), "adapters/system/system-ssh-executor");

    // Tear down the master (this also drops all forwards), then unlink the
    // local forward sockets best-effort.
    if (this.masterPromise) {
      try {
        await execFileAsync("ssh", [...this.baseArgs(), "-O", "exit", sshTarget(this.config)], {
          timeout: 5_000,
          env: sshChildEnv(this.config),
        });
      } catch (diagnosticFailure) {
        observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor"); /* master may already be gone */ }
    }
    this.masterPromise = null;
    this.socketForwards.clear();
    for (const socket of this.localSockets) {
      await unlink(socket).catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "adapters/system/system-ssh-executor");
      });
    }
    this.localSockets.clear();
  }
}
