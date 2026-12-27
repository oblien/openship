import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rename, rm, cp, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { connect, createServer } from "node:net";
import { Server, type Connection } from "ssh2";
import { SshExecutor } from "../../adapters/src/system/ssh-executor";
import type { CommandExecutor } from "@repo/adapters";
import type { AssistantConnectionRow } from "@repo/db";

const host = vi.hoisted(() => ({
  executor: undefined as CommandExecutor | undefined,
  ssh: undefined as SshExecutor | undefined,
  server: { id: "isolated-assistant-server", workspaceId: null as string | null },
  proxyCalls: 0,
  forceRefreshes: 0,
  startupDelay: false,
  proxyFailure: 0,
}));
vi.mock("../src/engine/modules/assistant/target-access", () => ({
  revalidateAssistantTarget: async () => host.server,
}));
vi.mock("../src/engine/lib/server-execution", () => ({
  acquireServerExecution: async () => ({
    executor: host.executor,
    server: host.server,
    run: (fn: any) => fn(host.executor),
    release: async () => {},
  }),
  withServerExecution: async (_org: string, _server: string, fn: any) => fn(host.executor),
}));
vi.mock("../src/engine/lib/ssh-manager", () => ({ sshManager: { acquire: async () => host.ssh } }));
vi.mock("../src/engine/lib/provision-lock", () => ({
  createProvisionLock: () => ({ run: (fn: any) => fn() }),
}));
vi.mock("../src/engine/lib/cloud-workspace-host", () => ({
  readCloudWorkspaceConnection: async (organization: string, workspace: string) => {
    expect(organization).toBe("assistant-native-test");
    expect(workspace).toBe("owned-workspace");
    return {
      binding: { workspaceId: "owned-provider-vm" },
      client: {
        vm: (id: string) => {
          expect(id).toBe("owned-provider-vm");
          return {
            runtime: async (options?: { force?: boolean }) => {
              if (options?.force) host.forceRefreshes++;
              return {
                proxy: (port: number) => ({
                  fetch: async (path: string, init: RequestInit) => {
                    const headers = new Headers(init.headers);
                    expect(headers.has("Authorization")).toBe(false);
                    expect(headers.get("X-Mindwire-Token")).toMatch(/^[a-f0-9]{64}$/);
                    if (++host.proxyCalls === 1) return new Response(null, { status: 401 });
                    if (host.proxyFailure) return new Response(null, { status: host.proxyFailure });
                    try {
                      return await fetch(`http://127.0.0.1:${port}${path}`, init);
                    } catch (error) {
                      if ((error as { cause?: { code?: string } }).cause?.code !== "ECONNREFUSED")
                        throw error;
                      // Managed VM gateways expose a stopped loopback service as HTTP 502.
                      return Response.json({ error: "Upstream connection refused" }, { status: 502 });
                    }
                  },
                }),
              };
            },
          };
        },
      },
    };
  },
}));
import {
  createRemoteAssistantClient,
  assistantProfileKey,
} from "../src/engine/modules/assistant/remote-target";
import type { AssistantNativeClient } from "../src/engine/modules/assistant/native-target";
import * as releases from "../src/engine/modules/assistant/mindwire-release";
import { nativeAgents } from "../src/engine/modules/assistant/native-agents";

// Explicit opt-in: downloads the SDK-matched daemon if absent. Native account login/logout is never called.
describe.skipIf(process.env.OPENSHIP_ASSISTANT_E2E !== "1")(
  "Assistant daemon on an isolated SSH host",
  () => {
    let directory: string, server: Server;
    const clients: AssistantNativeClient[] = [];
    const sshConnections = new Set<Connection>();
    const rows: AssistantConnectionRow[] = [];
    const connection = (user: string): AssistantConnectionRow => ({
      userId: user,
      organizationId: "assistant-native-test",
      clientId: `fixture-${user}`,
      origin: "https://assistant.example.test",
      serverId: host.server.id,
      createdAt: new Date(),
    });
    beforeAll(async () => {
      directory = await mkdtemp("/tmp/opsh-assistant-ssh-");
      const key = generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ type: "pkcs1", format: "pem" })
        .toString();
      server = new Server({ hostKeys: [key] }, (client) => {
        sshConnections.add(client);
        client.on("close", () => sshConnections.delete(client));
        client.on("error", () => {});
        client.on("authentication", (ctx) =>
          ctx.method === "password" && ctx.password === "fixture-only"
            ? ctx.accept()
            : ctx.reject(),
        );
        client.on("ready", () => {
          client.on("session", (accept) => {
            const session = accept();
            session.on("exec", (acceptExec, _reject, info) => {
              const channel = acceptExec();
              const child = spawn("/bin/bash", ["-c", info.command], {
                cwd: directory,
                env: { PATH: process.env.PATH, HOME: directory, LANG: "en_US.UTF-8" },
                stdio: ["pipe", "pipe", "pipe"],
              });
              channel.pipe(child.stdin);
              child.stdout.pipe(channel, { end: false });
              child.stderr.pipe(channel.stderr, { end: false });
              child.on("close", (code) => {
                channel.exit(code ?? 1);
                channel.end();
              });
              channel.on("close", () => {
                if (child.exitCode === null) child.kill();
              });
            });
          });
          client.on("tcpip", (accept, reject, info) => {
            if (info.destIP !== "127.0.0.1") {
              reject();
              return;
            }
            const socket = connect(info.destPort, "127.0.0.1");
            socket.once("connect", () => {
              const channel = accept();
              socket.pipe(channel).pipe(socket);
              channel.on("error", () => socket.destroy());
              channel.on("close", () => socket.destroy());
              socket.on("error", () => channel.destroy());
            });
            socket.once("error", () => {
              try {
                reject();
              } catch {}
            });
          });
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      host.ssh = new SshExecutor({
        host: "127.0.0.1",
        port: (server.address() as { port: number }).port,
        username: "fixture",
        password: "fixture-only",
      });
      const check = (path: string) => {
        if (!path.startsWith(`${directory}/`))
          throw new Error("Fixture file operation escaped its temporary directory");
      };
      // File IO stays on the disposable target's filesystem; command and HTTP channels traverse real SSH.
      host.executor = {
        exec: (cmd, opts) =>
          host.ssh!.exec(
            host.startupDelay
              ? cmd.replace(
                  "nohup ",
                  "nohup /bin/sh -c 'sleep 5; exec \"$@\"' openship-test-delay ",
                )
              : cmd,
            opts,
          ),
        async writeFile(path, value, options) {
          check(path);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, value, { mode: options?.mode });
        },
        async readFile(path) {
          check(path);
          return readFile(path, "utf8");
        },
        async exists(path) {
          check(path);
          return stat(path).then(
            () => true,
            () => false,
          );
        },
        async rename(a, b) {
          check(a);
          check(b);
          await rename(a, b);
        },
        async rm(path) {
          check(path);
          await rm(path, { recursive: true, force: true });
        },
        async transferIn(from, to, _log, options) {
          check(to);
          for (const file of options?.includes ?? []) await cp(join(from, file), join(to, file));
        },
      } as CommandExecutor;
    }, 30000);

    afterAll(async () => {
      // Kill only these isolated test daemons using their authenticated idle-update leases.
      for (const client of clients) {
        try {
          const lease = await client.mindwire.service.acquireUpdate();
          process.kill(lease.pid, "SIGTERM");
        } catch {}
        await client.close();
      }
      await host.ssh?.dispose();
      for (const connection of sshConnections) connection.end();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      for (const row of rows)
        for (const purpose of ["assistant", "chat-apps", "assistant-setup"])
          await rm(`/tmp/openship-mw-${purpose}-${assistantProfileKey(row).slice(0, 20)}`, {
            recursive: true,
            force: true,
          });
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    it("reconnects offline and keeps the running daemon if its replacement cannot download", async () => {
      const row = connection("offline-reconnect");
      rows.push(row);
      const first = await createRemoteAssistantClient(row);
      clients.push(first);
      const path = join(
        directory,
        ".openship/assistants",
        assistantProfileKey(row),
        "service.json",
      );
      const original = JSON.parse(await readFile(path, "utf8"));
      await first.close();

      const download = vi
        .spyOn(releases, "remoteDaemonBinary")
        .mockRejectedValue(new Error("mirror offline"));
      try {
        const again = await createRemoteAssistantClient(row);
        clients.push(again);
        expect(download).not.toHaveBeenCalled();
        const outdated = JSON.stringify({ ...original, policy: "old" });
        await writeFile(path, outdated);
        await expect(createRemoteAssistantClient(row)).rejects.toThrow("mirror offline");
        expect(download).toHaveBeenCalledTimes(1);
        expect(await readFile(path, "utf8")).toBe(outdated);
        expect((await again.mindwire.health()).version).toBe(original.version);
      } finally {
        download.mockRestore();
      }
    }, 120000);

    it("installs privately, serves over SSH, reuses its daemon, and isolates members", async () => {
      const first = connection("alice"),
        second = connection("bob");
      rows.push(first, second);
      const a = await createRemoteAssistantClient(first);
      clients.push(a);
      const health = await a.mindwire.health();
      expect(health.version).toBeTruthy();
      expect(health.botsVersion).toBeGreaterThanOrEqual(9);
      const agent = await (
        await nativeAgents(a)
      ).create("ssh-investigator", "codex", {
        name: "SSH investigator",
        purpose: "Investigate downtime",
        instructions: "Report findings only.",
      });
      expect(agent.externalTools).toBe(true);
      const firstRoot = join(directory, ".openship/assistants", assistantProfileKey(first));
      const recordA = JSON.parse(await readFile(join(firstRoot, "service.json"), "utf8"));
      expect((await stat(join(firstRoot, "service.json"))).mode & 0o777).toBe(0o600);
      expect((await stat(firstRoot)).mode & 0o777).toBe(0o700);
      const launch = await readFile(join(firstRoot, "launch"), "utf8");
      expect(launch).toContain("127.0.0.1:");
      expect(launch).toContain("env -i");
      expect(launch).not.toContain("DATABASE_URL");
      expect(launch).not.toContain("BETTER_AUTH_SECRET");
      expect(await a.workspace("private-chat")).toContain(firstRoot);
      // Closing a controller releases its SSH tunnel without stopping the customer's daemon.
      await a.close();
      const again = await createRemoteAssistantClient(first);
      clients.push(again);
      expect((await again.mindwire.health()).version).toBe(health.version);
      expect(await (await nativeAgents(again)).get(agent.id)).toMatchObject({
        id: agent.id,
        externalTools: true,
      });
      const reused = JSON.parse(await readFile(join(firstRoot, "service.json"), "utf8"));
      expect(reused).toEqual(recordA);
      // A host process restart must discard the dead transport and preserve the profile.
      const workspace = await again.workspace("survives-restart");
      await writeFile(join(workspace, "fixture.txt"), "retained");
      const lease = await again.mindwire.service.acquireUpdate();
      process.kill(lease.pid, "SIGTERM");
      await vi.waitFor(async () => {
        await expect(again.mindwire.health()).rejects.toThrow();
      });
      expect(again.healthy()).toBe(false);
      await again.close();
      const recovered = await createRemoteAssistantClient(first);
      clients.push(recovered);
      expect((await recovered.mindwire.health()).version).toBe(health.version);
      expect(
        await readFile(join(await recovered.workspace("survives-restart"), "fixture.txt"), "utf8"),
      ).toBe("retained");
      const b = await createRemoteAssistantClient(second);
      clients.push(b);
      expect((await b.mindwire.health()).version).toBe(health.version);
      const secondRoot = join(directory, ".openship/assistants", assistantProfileKey(second));
      const recordB = JSON.parse(await readFile(join(secondRoot, "service.json"), "utf8"));
      expect(recordB.token).not.toBe(recordA.token);
      expect(secondRoot).not.toBe(firstRoot);
      expect(
        (
          await fetch(`http://127.0.0.1:${recordB.port}/healthz`, {
            headers: { Authorization: `Bearer ${recordA.token}` },
          })
        ).status,
      ).toBe(401);
    }, 120000);

    it("isolates chat connectors from the same member's assistant profile", async () => {
      const row = connection("chat-member");
      rows.push(row);
      const assistant = await createRemoteAssistantClient(row);
      clients.push(assistant);
      const chat = await createRemoteAssistantClient(row, "chat-apps");
      clients.push(chat);
      expect((await chat.mindwire.health()).version).toBeTruthy();
      const key = assistantProfileKey(row);
      const chatRoot = join(directory, ".openship/chat-apps", key);
      const assistantRoot = join(directory, ".openship/assistants", key);
      const chatRecord = JSON.parse(await readFile(join(chatRoot, "service.json"), "utf8"));
      const assistantRecord = JSON.parse(
        await readFile(join(assistantRoot, "service.json"), "utf8"),
      );
      expect(chatRecord.port).not.toBe(assistantRecord.port);
      expect(chatRecord.token).not.toBe(assistantRecord.token);
      expect((await stat(chatRoot)).mode & 0o777).toBe(0o700);
      const launch = await readFile(join(chatRoot, "launch"), "utf8");
      expect(launch).toContain("env -i");
      expect(launch).not.toContain(assistantRoot);
      expect(await chat.workspace("chat-commands")).toContain(chatRoot);
    }, 120000);

    it("waits for a slow host startup and keeps the same private endpoint on reconnect", async () => {
      const row = connection("slow-start");
      rows.push(row);
      host.startupDelay = true;
      try {
        const chat = await createRemoteAssistantClient(row, "chat-apps");
        clients.push(chat);
        expect((await chat.mindwire.health()).version).toBeTruthy();
        const path = join(
          directory,
          ".openship/chat-apps",
          assistantProfileKey(row),
          "service.json",
        );
        const first = JSON.parse(await readFile(path, "utf8"));
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        await chat.close();
        const reconnected = await createRemoteAssistantClient(row, "chat-apps");
        clients.push(reconnected);
        expect((await reconnected.mindwire.health()).version).toBeTruthy();
        expect(JSON.parse(await readFile(path, "utf8"))).toEqual(first);
      } finally {
        host.startupDelay = false;
      }
    }, 120000);

    it("starts on another port when the chosen one is taken", async () => {
      const row = connection("taken-port");
      rows.push(row);
      const other = createServer((socket) => socket.destroy());
      const reads = vi.spyOn(host.executor!, "readFile");
      let takenPort: number | undefined;
      const write = host.executor!.writeFile;
      const writes = vi.spyOn(host.executor!, "writeFile").mockImplementation(async (...args) => {
        const port = /ADDR=127\.0\.0\.1:(\d+)/.exec(String(args[1]))?.[1];
        if (port && takenPort === undefined) {
          // Race the first launch after its preflight check.
          takenPort = Number(port);
          await new Promise<void>((resolve, reject) => {
            other.once("error", (error: NodeJS.ErrnoException) =>
              error.code === "EADDRINUSE" ? resolve() : reject(error),
            );
            other.listen(Number(port), "127.0.0.1", resolve);
          });
        }
        await write(...args);
      });
      try {
        clients.push(await createRemoteAssistantClient(row));
        const path = join(
          directory,
          ".openship/assistants",
          assistantProfileKey(row),
          "service.json",
        );
        const { port } = JSON.parse(await readFile(path, "utf8"));
        expect(takenPort).toBeDefined();
        expect(port).not.toBe(takenPort);
        expect(reads.mock.calls.some(([file]) => file.endsWith("/service.log"))).toBe(false);
      } finally {
        reads.mockRestore();
        writes.mockRestore();
        if (other.listening) other.close();
      }
    }, 120000);

    it("uses the managed VM loopback proxy without exposing or replacing its gateway credential", async () => {
      host.server.workspaceId = "owned-workspace";
      const row = connection("carol");
      rows.push(row);
      const client = await createRemoteAssistantClient(row);
      clients.push(client);
      expect((await client.mindwire.health()).version).toBeTruthy();
      expect(host.proxyCalls).toBeGreaterThan(1);
      expect(host.forceRefreshes).toBe(1);
      await expect(client.mindwire.service.updateStatus()).resolves.toMatchObject({ idle: true });
    }, 120000);

    it("recovers a stopped managed daemon when its saved endpoint returns gateway 502", async () => {
      host.server.workspaceId = "owned-workspace";
      const row = connection("stopped-managed-daemon");
      rows.push(row);
      const client = await createRemoteAssistantClient(row);
      clients.push(client);
      const root = join(directory, ".openship/assistants", assistantProfileKey(row));
      const previous = JSON.parse(await readFile(join(root, "service.json"), "utf8"));
      const workspace = await client.workspace("retained-chat");
      await writeFile(join(workspace, "fixture.txt"), "retained");
      const lease = await client.mindwire.service.acquireUpdate();
      process.kill(lease.pid, "SIGTERM");
      await vi.waitFor(async () => {
        await expect(client.mindwire.health()).rejects.toMatchObject({ status: 502 });
      });
      await client.close();
      const recovered = await createRemoteAssistantClient(row);
      clients.push(recovered);
      expect((await recovered.mindwire.health()).version).toBeTruthy();
      expect(
        await readFile(join(await recovered.workspace("retained-chat"), "fixture.txt"), "utf8"),
      ).toBe("retained");
      const next = JSON.parse(await readFile(join(root, "service.json"), "utf8"));
      expect(next.token).not.toBe(previous.token);
    }, 120000);

    it.each([502, 503, 504, 409])(
      "preserves a reachable daemon when its proxy returns HTTP %s",
      async (status) => {
        host.server.workspaceId = "owned-workspace";
        const row = connection(`reachable-managed-${status}`);
        rows.push(row);
        const client = await createRemoteAssistantClient(row);
        clients.push(client);
        const path = join(
          directory,
          ".openship/assistants",
          assistantProfileKey(row),
          "service.json",
        );
        const before = await readFile(path, "utf8");
        host.proxyFailure = status;
        try {
          await expect(createRemoteAssistantClient(row)).rejects.toThrow(
            status === 409 ? "409" : "could not be safely updated",
          );
        } finally {
          host.proxyFailure = 0;
        }
        expect((await client.mindwire.health()).version).toBeTruthy();
        expect(await readFile(path, "utf8")).toBe(before);
      },
      120000,
    );

    it("keeps a managed CLI installation separate from scoped execution and uses the installed binary through its wrapper", async () => {
      host.server.workspaceId = "owned-workspace";
      const row = connection("managed-tools");
      rows.push(row);
      const installer = await createRemoteAssistantClient(row, "assistant-setup");
      clients.push(installer);
      const key = assistantProfileKey(row);
      const installRoot = join(directory, ".openship/assistant-setup", key);
      const cliRoot = join(installRoot, "toolchains/claude");
      const binary = join(cliRoot, "versions/2.2.0/bin/claude");
      await mkdir(dirname(binary), { recursive: true });
      // A stand-in for Mindwire's selected binary: only reports capabilities,
      // never installs a package, signs in, or calls a model.
      await writeFile(
        binary,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.2.0"; else echo "--tools --strict-mcp-config --setting-sources --disable-slash-commands --no-chrome"; fi\n',
        { mode: 0o700 },
      );
      await writeFile(join(cliRoot, "selected.json"), JSON.stringify({ version: "2.2.0" }));
      const client = await createRemoteAssistantClient(row);
      clients.push(client);
      expect(client.setup).toBeTypeOf("function");
      const probe = await client.probe("claude");
      expect(probe).toMatchObject({ available: true, path: binary, version: "2.2.0" });
      const executionRoot = join(directory, ".openship/assistants", key);
      const wrapper = await readFile(join(executionRoot, "bin/claude"), "utf8");
      expect(wrapper).toContain(binary);
      expect(wrapper).toContain("--strict-mcp-config");
      expect(wrapper).toContain("--tools");
      await expect(
        stat(join(executionRoot, "toolchains/claude/selected.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      const execution = JSON.parse(await readFile(join(executionRoot, "service.json"), "utf8"));
      const installation = JSON.parse(await readFile(join(installRoot, "service.json"), "utf8"));
      expect(execution.port).not.toBe(installation.port);
      expect(execution.token).not.toBe(installation.token);
      expect((await installer.mindwire.withAgent("claude-code").setupStatus()).started).toBe(false);
    }, 120000);
  },
);
