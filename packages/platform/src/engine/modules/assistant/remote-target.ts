import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { basename, dirname, posix } from "node:path";
import { Mindwire, SDK_VERSION, type TargetHandle } from "mindwire";
import { probePortListeningOnce, sq, type CommandExecutor } from "@repo/adapters";
import type { AssistantConnectionRow } from "@repo/db";
import type { AssistantProvider } from "@repo/contracts";
import { AppError } from "@repo/core";
import { createProvisionLock } from "../../lib/provision-lock";
import { acquireServerExecution, withServerExecution } from "../../lib/server-execution";
import { readCloudWorkspaceConnection } from "../../lib/cloud-workspace-host";
import { tunnelForward } from "../../lib/ssh-tunnel";
import { revalidateAssistantTarget } from "./target-access";
import {
  assistantEnvironment,
  harnessWrapper,
  inspectHarness,
  HARNESS,
  type HarnessProbe,
} from "./harness-policy";
import { CODEX_GUARD } from "./codex-guard";
import type { AssistantNativeClient, MindwireHostConnection } from "./native-target";
import { remoteDaemonBinary } from "./mindwire-release";
import { managedHarness } from "./managed-harness";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const assistantProfileKey = (
  connection: Pick<AssistantConnectionRow, "userId" | "organizationId" | "serverId">,
) => hash(JSON.stringify([connection.organizationId, connection.userId, connection.serverId]));
const fail = (message: string) => new AppError(message, 503, "ASSISTANT_HOST_UNAVAILABLE");
const variables = (env: NodeJS.ProcessEnv) =>
  Object.entries(env)
    .filter((pair): pair is [string, string] => pair[1] !== undefined)
    .map(([key, value]) => sq(`${key}=${value}`))
    .join(" ");
type Installed = { port: number; token: string; version: string; policy: string };

async function writeAtomic(executor: CommandExecutor, path: string, value: string, mode: number) {
  const temporary = `${path}.${randomUUID()}`;
  await executor.writeFile(temporary, value, { mode });
  if (executor.rename) await executor.rename(temporary, path);
  else await executor.exec(`mv -f -- ${sq(temporary)} ${sq(path)}`);
}

/** Only a failed bind by this launch permits another daemon. Keep the log
 * on the host and read a bounded tail only once the child has exited. */
async function portConflict(
  executor: CommandExecutor,
  pid: string,
  port: number,
  log: string,
  deadline: number,
): Promise<boolean> {
  const remaining = deadline - Date.now();
  if (remaining <= 0 || !/^[1-9][0-9]*$/.test(pid)) return false;
  const message = sq(`:${port}: bind: address already in use`);
  const result = await executor.exec(
    `if ! kill -0 ${pid} 2>/dev/null && tail -c 4096 < ${sq(log)} | grep -Fq ${message}; then printf busy; fi`,
    { timeout: Math.min(remaining, 2000) },
  ).catch(() => {
    /* diagnostics-ignore: An inconclusive check must keep waiting for the original daemon. */
    return "";
  });
  return result.trim() === "busy";
}

/** Customer-host transport only. Provisioning uses the same owned execution boundary as deployments. */
export async function createRemoteAssistantClient(
  connection: MindwireHostConnection,
  purpose: "assistant" | "chat-apps" | "assistant-setup" = "assistant",
): Promise<AssistantNativeClient> {
  const server = await revalidateAssistantTarget(connection, connection.serverId);
  if (!server) throw fail("Choose a server for this assistant.");
  const access = await acquireServerExecution(connection.organizationId, server.id);
  let closed = false;
  let failed = false;
  let handle: TargetHandle | undefined;
  let tools: ReturnType<typeof managedHarness> | undefined;
  const assertAccess = () => revalidateAssistantTarget(connection, server.id);
  try {
    const [system, home, searchPath] = await access.run(async (executor) =>
      Promise.all([
        executor.exec("uname -sm"),
        executor.exec('printf "%s" "$HOME"'),
        executor.exec('printf "%s" "$PATH"'),
      ]),
    );
    const [os, machine] = system.trim().split(/\s+/);
    if (!["Linux", "Darwin"].includes(os!) || !["x86_64", "aarch64", "arm64"].includes(machine!))
      throw fail("Remote assistants require Linux or macOS on ARM64 or x64.");
    if (!home.startsWith("/") || home.includes("\n"))
      throw fail("The server has no valid home directory.");
    const root = posix.join(
      home.trim(),
      ".openship",
      purpose === "assistant" ? "assistants" : purpose,
      assistantProfileKey(connection),
    );
    const temporary = `/tmp/openship-mw-${purpose}-${assistantProfileKey(connection).slice(0, 20)}`;
    const mcpUrl = `${connection.origin}/api/mcp`;
    if (new URL(mcpUrl).protocol !== "https:")
      throw fail("Remote assistants require an HTTPS OpenShip API.");
    const env = {
      ...assistantEnvironment(
        root,
        `${root}/bin:${searchPath.trim() || "/usr/local/bin:/usr/bin:/bin"}`,
      ),
      OPENSHIP_ASSISTANT_MCP_URL: mcpUrl,
      TMPDIR: temporary,
      TMP: temporary,
      TEMP: temporary,
    };
    if (server.workspaceId && purpose === "assistant") {
      tools = managedHarness({
        directory: posix.join(
          home.trim(),
          ".openship",
          "assistant-setup",
          assistantProfileKey(connection),
        ),
        executor: access.executor,
        connect: () => createRemoteAssistantClient(connection, "assistant-setup"),
      });
    }
    // These folders contain only this member's agent sign-in and chats. Never import server-admin auth.
    await access.run((executor) =>
      executor.exec(
        `umask 077; mkdir -p -- ${[root, "home", "home/.codex", "home/.claude", "bin", "tmp", "cache", "work", "toolchains"].map((p) => sq(p === root ? p : `${root}/${p}`)).join(" ")}; chmod 700 ${sq(root)}`,
      ),
    );
    await access.run((executor) =>
      executor.exec(
        `umask 077; mkdir -p -- ${sq(temporary)}; test ! -L ${sq(temporary)} && test -O ${sq(temporary)} && chmod 700 ${sq(temporary)}`,
      ),
    );
    const probes = new Map<AssistantProvider, { at: number; result: HarnessProbe }>();
    async function probe(provider: AssistantProvider) {
      await assertAccess();
      const cached = probes.get(provider);
      if (cached && Date.now() - cached.at < 3000) return cached.result;
      return createProvisionLock(
        `assistant:probe:${server!.id}:${assistantProfileKey(connection)}:${provider}`,
      ).run(async () => {
        const executor = access.executor;
        const setup = await tools?.state(provider);
        if (setup)
          return {
            provider,
            available: false,
            version: "",
            flags: [],
            setup,
            issue:
              setup.state === "installing"
                ? `Preparing ${HARNESS[provider].name} in your Cloud instance…`
                : `Could not finish setting up ${HARNESS[provider].name}. Retry setup.`,
          };
        const find = async (binary: string) => {
          try {
            const value = (
              await executor.exec(`/bin/bash -lc ${sq(`type -P -- ${sq(binary)}`)}`, {
                timeout: 10000,
              })
            ).trim();
            return value.startsWith("/") &&
              !value.includes("\n") &&
              !value.startsWith(`${root}/bin/`)
              ? value
              : undefined;
          } catch {
            /* diagnostics-ignore: A missing remote binary makes this PATH candidate unavailable. */
            return undefined;
          }
        };
        const path = (await tools?.executable(provider)) ?? (await find(HARNESS[provider].binary));
        const node = provider === "codex" ? await find("node") : undefined;
        const result = await inspectHarness(provider, path, async (args) => {
          const output = await access.run((ex) =>
            ex.exec(`env -i ${variables(env)} ${sq(path!)} ${args.map(sq).join(" ")}`, {
              timeout: 10000,
            }),
          );
          if (Buffer.byteLength(output) > 256000)
            throw fail("Agent inspection returned too much data.");
          return output;
        });
        if (result.available && provider === "codex" && !node) {
          result.available = false;
          result.issue =
            "Install a supported Node.js runtime on this server to use the scoped Codex connection.";
        }
        if (!result.available && tools) {
          result.setup = { state: "required" };
          result.issue = `Set up ${HARNESS[provider].name} in your Cloud instance, then connect your account.`;
        }
        await writeAtomic(executor, `${root}/bin/codex-guard.mjs`, CODEX_GUARD, 0o600);
        await writeAtomic(
          executor,
          `${root}/bin/${HARNESS[provider].binary}`,
          harnessWrapper(`${root}/bin`, result, node),
          0o700,
        );
        probes.set(provider, { at: Date.now(), result });
        return result;
      });
    }

    async function transport(record: Installed): Promise<TargetHandle> {
      if (server!.workspaceId) {
        const owned = await readCloudWorkspaceConnection(
          connection.organizationId,
          server!.workspaceId,
        );
        let runtime = await owned.client.vm(owned.binding.workspaceId!).runtime();
        const baseUrl = "http://openship-assistant.invalid";
        return {
          id: `assistant:${server!.id}`,
          baseUrl,
          async fetch(input, init = {}) {
            // Callers reauthorize before every operation. Retained transport must still
            // allow the worker to cancel its own run after that authorization is removed.
            const url = new URL(input);
            if (url.origin !== baseUrl) throw fail("Invalid assistant transport destination.");
            const headers = new Headers(init.headers);
            // The provider proxy reserves Authorization for its own rotating gateway credential.
            headers.delete("Authorization");
            headers.set("X-Mindwire-Token", record.token);
            const send = () =>
              runtime.proxy(record.port).fetch(`${url.pathname}${url.search}`, {
                ...init,
                signal: init.signal ?? undefined,
                headers,
              });
            let result = await send();
            if (result.status === 401) {
              runtime = await owned.client
                .vm(owned.binding.workspaceId!)
                .runtime({ force: true });
              result = await send();
            }
            return result;
          },
          async stop() {}, // Closing a control-plane client must never stop a customer's VM.
        };
      }
      const tunnel = await tunnelForward(server!.id, record.port, { preferredPort: 0 });
      return {
        id: `assistant:${server!.id}`,
        baseUrl: `http://127.0.0.1:${tunnel.localPort}`,
        token: record.token,
        stop: () => tunnel.close(),
      };
    }

    async function provision(): Promise<TargetHandle> {
      return createProvisionLock(
        `mindwire:${purpose}:host:${server!.id}:${assistantProfileKey(connection)}`,
      ).run(async () => {
        await assertAccess();
        const policy = hash(JSON.stringify([CODEX_GUARD, harnessWrapper.toString(), mcpUrl]));
        const resolveBinary = () =>
          remoteDaemonBinary(
            os === "Linux" ? "linux" : "darwin",
            machine === "x86_64" ? "x64" : "arm64",
          );
        let replacement: string | undefined;
        let record: Installed | undefined;
        try {
          const value = JSON.parse(await access.executor.readFile(`${root}/service.json`));
          if (
            Number.isInteger(value.port) &&
            value.port > 1024 &&
            value.port < 65536 &&
            /^[a-f0-9]{64}$/.test(value.token)
          )
            record = value;
        } catch {
          /* diagnostics-ignore: A missing or incomplete install record is rebuilt under the provisioning lock. */
          /* First installation or an interrupted atomic write. */
        }
        if (record) {
          const previous = await transport(record);
          const existing = new Mindwire({
            target: { name: "existing-assistant", connect: async () => previous },
            requestTimeoutMs: 5000,
          });
          let retained = false;
          try {
            const health = await existing.health().catch(async (error: unknown) => {
              // A managed gateway can report a dead loopback listener as 502/503/504.
              // Confirm inside the guest before rebuilding. Never replace a busy daemon.
              if (
                error &&
                typeof error === "object" &&
                "status" in error &&
                ![502, 503, 504].includes(Number(error.status))
              )
                throw error;
              const output = await access.executor.exec(
                `curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${record.port}/healthz || true`,
              );
              if (output.trim() !== "000")
                throw fail(
                  "The assistant service could not be safely updated. Finish its active work and retry.",
                );
              return null;
            });
            if (health?.version === SDK_VERSION && record.policy === policy) {
              retained = true;
              return previous;
            }
            if (health) {
              // Verify the replacement before acquiring a lease or stopping the old daemon.
              replacement = await resolveBinary();
              const lease = await existing.service.acquireUpdate();
              if (!Number.isSafeInteger(lease.pid) || lease.pid <= 1)
                throw fail("Invalid assistant update lease.");
              await access.run((ex) => ex.exec(`kill -TERM ${lease.pid}`));
            }
          } finally {
            if (!retained) await previous.stop();
          }
        }
        const binary = replacement ?? (await resolveBinary());
        await withServerExecution(
          connection.organizationId,
          server!.id,
          async (executor) => {
            const staged = `${root}/release-${randomUUID()}`;
            await executor.exec(`umask 077; mkdir -p -- ${sq(staged)}`);
            try {
              await executor.transferIn(dirname(binary), staged, undefined, {
                excludes: [],
                includes: [basename(binary)],
              });
              await executor.exec(
                `chmod 700 ${sq(`${staged}/${basename(binary)}`)}; mv -f -- ${sq(`${staged}/${basename(binary)}`)} ${sq(`${root}/mindwired`)}`,
              );
            } finally {
              await executor.rm(staged);
            }
          },
          { mutation: true, scope: "assistant" },
        );
        const startupDeadline = Date.now() + 30_000;
        const log = `${root}/service.log`;
        for (let attempt = 0; attempt < 3 && Date.now() < startupDeadline; attempt++) {
          const port = randomInt(20000, 60000);
          if (await probePortListeningOnce(access.executor, port)) continue;
          if (Date.now() >= startupDeadline) break;
          const next: Installed = {
            port,
            token: randomBytes(32).toString("hex"),
            version: SDK_VERSION,
            policy,
          };
          const daemonEnv = {
            ...env,
            ADDR: `127.0.0.1:${next.port}`,
            AGENT_CWD: `${root}/work`,
            STATE_PATH: `${root}/state.json`,
            DAEMON_TOKEN: next.token,
            AGENT_TYPE: "codex",
            MINDWIRE_AUTH_SOURCE: JSON.stringify({
              home: `${root}/home`,
              environment: {},
              reuse: "manual",
            }),
          };
          // No API/Stripe/database environment is forwarded, and no host-native auth is read.
          await writeAtomic(
            access.executor,
            `${root}/launch`,
            `#!/bin/sh\ncd ${sq(`${root}/work`)} || exit 1\nexec env -i ${variables(daemonEnv)} ${sq(`${root}/mindwired`)}\n`,
            0o700,
          );
          // Keep the private endpoint recoverable if startup or its response is delayed.
          // A retry can authenticate and reuse this daemon instead of losing its identity.
          await writeAtomic(access.executor, `${root}/service.json`, JSON.stringify(next), 0o600);
          const pid = await access.run((executor) =>
            executor.exec(
              `umask 077; nohup ${sq(`${root}/launch`)} > ${sq(log)} 2>&1 < /dev/null & printf '%s' "$!"`,
            ),
          );
          const connected = await transport(next);
          const check = new Mindwire({
            target: { name: "assistant-check", connect: async () => connected },
            requestTimeoutMs: 1000,
          });
          while (Date.now() < startupDeadline) {
            try {
              if ((await check.health()).version === SDK_VERSION) return connected;
            } catch {
              /* diagnostics-ignore: Readiness is polled during startup; the bounded deadline reports failure. */
            }
            if (await portConflict(access.executor, pid.trim(), port, log, startupDeadline)) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          await connected.stop();
        }
        throw fail(
          "Mindwire could not start on the selected server. Check that host's available memory and loopback networking.",
        );
      });
    }
    const mindwire = new Mindwire({
      agent: "codex",
      requestTimeoutMs: 30000,
      target: {
        name: `openship-server:${server.id}`,
        async connect() {
          if (closed) throw fail("The assistant host connection is closed.");
          handle = await provision();
          const request = handle.fetch ?? globalThis.fetch;
          handle.fetch = async (input, init) => {
            try {
              return await request(input, init);
            } catch (error) {
              // A deliberate stream cancellation is not a failed host. Network failures
              // invalidate this client; the next explicit request can reconnect without
              // replaying an operation whose outcome is unknown.
              if (!init?.signal?.aborted) failed = true;
              throw error;
            }
          };
          return handle;
        },
      },
    });
    await mindwire.health();
    return {
      mindwire,
      probe,
      ...(tools
        ? {
            setup: async (provider: AssistantProvider) => {
              await assertAccess();
              await tools!.start(provider);
              probes.delete(provider);
            },
          }
        : {}),
      healthy: () => !closed && !failed,
      async workspace(id) {
        await assertAccess();
        const directory = `${root}/work/${hash(id)}`;
        await access.run((executor) => executor.exec(`umask 077; mkdir -p -- ${sq(directory)}`));
        return directory;
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          try {
            await tools?.close();
          } finally {
            await mindwire.close();
          }
        } finally {
          await handle?.stop();
          await access.release();
        }
      },
    };
  } catch (error) {
    await handle?.stop();
    await access.release();
    throw error;
  }
}
