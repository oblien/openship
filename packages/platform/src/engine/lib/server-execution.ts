import { reportCaughtError as observeCaughtError } from "@repo/core/diagnostics";
import { AppError, NotFoundError, safeErrorMessage } from "@repo/core";
import { repos, tryAcquireAdvisoryLock, type Server } from "@repo/db";
import type { CommandExecutor, ShellOptions } from "@repo/adapters";
import { assertServerExecution, assertDeploymentServer } from "../modules/system/server-access";
import { openCloudWorkspaceExecutor } from "./cloud-workspace-host";
import { sshManager, type ReachabilityDiagnosis } from "./ssh-manager";
import { withCloudWorkspaceActivity, holdCloudWorkspaceActivity } from "./cloud-workspace-lock";

/** One connection boundary for host commands, monitoring and terminals. Callers
 * authorize serverId first; this also checks tenant ownership before connecting. */
export async function acquireServerExecution(organizationId: string, serverId: string, options?: { migration: true }) {
  const server = await repos.server.getInOrganization(serverId, organizationId);
  if (!server) throw new NotFoundError("Server", serverId);
  if (!options?.migration || server.purpose !== "migration_source") assertDeploymentServer(server);
  let executor: CommandExecutor;
  let dispose: () => void | Promise<void>;
  if (server.workspaceId) {
    executor = await openCloudWorkspaceExecutor(organizationId, server.workspaceId);
    dispose = () => executor.dispose();
  } else if (server.oblienCredentialId && server.oblienVmId) {
    await assertServerExecution(server);
    const { connectedOblienVm } = await import("./connected-oblien-vm");
    const connection = await connectedOblienVm(organizationId, server.oblienCredentialId, server.oblienVmId);
    executor = connection.executor;
    dispose = () => connection.dispose();
  } else {
    if (!(options?.migration && server.purpose === "migration_source")) {
      await assertServerExecution(server);
    }
    sshManager.retain(serverId);
    try {
      executor = await sshManager.acquire(serverId);
    } catch (error) {
      sshManager.release(serverId);
      throw error;
    }
    dispose = () => sshManager.release(serverId);
  }
  let released = false;
  return {
    server,
    executor,
    run<T>(work: (executor: CommandExecutor) => Promise<T>): Promise<T> {
      return server.workspaceId || server.oblienCredentialId ? work(executor) : sshManager.withExecutor(serverId, work);
    },
    async release() {
      if (released) return;
      released = true;
      await dispose();
    },
  };
}

export async function withServerExecution<T>(
  organizationId: string,
  serverId: string,
  work: (executor: CommandExecutor) => Promise<T>,
  options?: { mutation: true; scope?: string },
) {
  const run = async () => {
    const connection = await acquireServerExecution(organizationId, serverId);
    try {
      return await connection.run(work);
    } finally {
      await connection.release();
    }
  };
  if (!options?.mutation) return run();
  const server = await repos.server.getInOrganization(serverId, organizationId);
  if (!server) throw new NotFoundError("Server", serverId);
  return withCloudWorkspaceActivity(server.workspaceId, run, undefined, { scope: options.scope ?? "server" });
}

type ServerDiagnosis = Omit<ReachabilityDiagnosis, "code"> & {
  code: ReachabilityDiagnosis["code"] | "managed_unavailable";
};

export async function diagnoseServerConnection(organizationId: string, server: Server): Promise<ServerDiagnosis> {
  try {
    if (!server.workspaceId && !server.oblienCredentialId)
      return await sshManager.diagnoseReachability(server.id);
    await withServerExecution(organizationId, server.id, executor =>
      executor.exec("true", { timeout: 10_000 }));
    return { reachable: true, code: "ok" };
  } catch (error) {
    observeCaughtError(error, "platform/engine/lib/server-execution");
    return { reachable: false, code: "unknown", hint: safeErrorMessage(error) };
  }
}

/** The terminal registry owns release until final close, including park/resume. */
const managedShells = new Set<string>();

export async function openServerShell(
  organizationId: string,
  serverId: string,
  options?: ShellOptions,
) {
  const connection = await acquireServerExecution(organizationId, serverId);
  const terminalId = connection.server.oblienVmId ?? serverId;
  let slot: Awaited<ReturnType<typeof tryAcquireAdvisoryLock>>;
  let ownsSlot = false;
  let released = false;
  let shell: Awaited<ReturnType<NonNullable<CommandExecutor["openShell"]>>> | undefined;
  let releaseActivity: (() => Promise<void>) | undefined;
  const release = async () => {
    if (released) return;
    released = true;
    try {
      try {
        await shell?.close();
      } finally {
        await connection.release();
      }
    } finally {
      try {
        await slot?.release();
      } finally {
        try { await releaseActivity?.(); }
        finally { if (ownsSlot) managedShells.delete(terminalId); }
      }
    }
  };
  try {
    if (!connection.executor.openShell)
      throw new AppError(
        "This server connection does not support an interactive terminal",
        409,
        "SERVER_TERMINAL_UNAVAILABLE",
      );
    if (connection.server.workspaceId || connection.server.oblienVmId) {
      // The provider accepts one terminal socket per VM. Refuse a second host
      // session across replicas instead of disconnecting another user's terminal.
      const busy = () =>
        new AppError(
          "The managed server terminal is busy. Close its existing session and retry.",
          409,
          "SERVER_TERMINAL_BUSY",
        );
      if (managedShells.has(terminalId)) throw busy();
      managedShells.add(terminalId);
      ownsSlot = true;
      slot = await tryAcquireAdvisoryLock(`cloud:server-terminal:${terminalId}`);
      if (!slot) throw busy();
      if (connection.server.workspaceId) {
        const activity = await holdCloudWorkspaceActivity(connection.server.workspaceId, "terminal");
        releaseActivity = activity.release;
        shell = await activity.run(() => connection.executor.openShell!(options));
      } else shell = await connection.executor.openShell(options);
    } else {
      shell = await connection.executor.openShell(options);
    }
    shell.onClose(() => {
      void release().catch((diagnosticFailure) => {
        observeCaughtError(diagnosticFailure, "platform/engine/lib/server-execution");
      });
    });
    return { shell, release };
  } catch (error) {
    await release();
    throw error;
  }
}
