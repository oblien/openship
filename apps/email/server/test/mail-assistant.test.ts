import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Mindwire } from "mindwire";
import * as imapDriver from "../src/lib/imap-driver";
import * as embedded from "../src/mail/assistant-local";
import { Hono } from "hono";
import { trpcServer } from "@hono/trpc-server";
import { createTRPCClient, httpBatchStreamLink } from "@trpc/client";
import superjson from "superjson";
import { router } from "../src/trpc/trpc";
import { aiRouter, assistantRouter } from "../src/trpc/routes/assistant";
import { buildContext } from "../src/ctx";
import { eq } from "drizzle-orm";
import { db, schema } from "../src/db";
import { env } from "../src/env";
import { mailboxId, type MailboxCredentials } from "../src/mail/identity";
import {
  assistantState,
  askAssistant,
  configureAssistant,
  streamAssistant,
  cancelAssistant,
} from "../src/mail/assistant";
import { authenticateGrant, createGrant } from "../src/mail/grants";
import { assistantRuntime, assistantTarget } from "../src/mail/assistant-targets";
import { bindHostedSending, sharedHosting } from "../src/mail/sending-settings";
import { mailMcpRoutes } from "../src/mail/mcp";
import { listJobs } from "../src/mail/outbox";
import {
  connectAssistant,
  disconnectAssistant,
  prepareAssistant,
} from "../src/mail/assistant-connections";

type Turn = Parameters<Mindwire["turn"]>[0];
const alice: MailboxCredentials = {
  email: "assistant@example.test",
  password: "test-only",
  imapHost: "mail.example.test",
  imapPort: 993,
  smtpHost: "mail.example.test",
  smtpPort: 587,
};
const bob = { ...alice, email: "other@example.test" };
const hostToken = "mail-fixture-host-token-only";

// Exercise the installed SDK over HTTP/SSE. Only the remote daemon/LLM is a fixture;
// mailbox authorization, MCP transport, persistence and the assistant controller are real.
function runtimeFixture() {
  const state = {
    configured: true,
    authenticated: true,
    savedKey: "",
    providers: {} as Record<string, { name: string; hasKey: boolean; models: string[] }>,
    authError: false,
    logoutError: false,
    setupRunning: false,
    onAuthStep: async () => {},
    botsVersion: 9,
    requests: [] as string[],
    turns: [] as Turn[],
    projects: [] as { id: string; path: string }[],
    bots: [] as { id: string; projectId: string; externalTools: boolean }[],
    deleted: [] as string[],
    cancelled: [] as string[],
    onHealth: async () => {},
    onTurn: async (_turn: Turn) => {},
    events: [
      { type: "text", itemId: "answer", text: "Hello", delta: false },
      { type: "text", itemId: "answer", text: " there", delta: true },
      { type: "result", result: { text: "Hello there" } },
    ] as unknown[],
  };
  const runs = new Map<string, { id: string; chatId: string; status: string }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${hostToken}`)
        return new Response("", { status: 401 });
      const url = new URL(request.url);
      const path = url.pathname;
      state.requests.push(`${request.method} ${path}`);
      if (path === "/healthz") {
        await state.onHealth();
        return Response.json({ ok: true, botsVersion: state.botsVersion });
      }
      if (path === "/agent")
        return Response.json({
          configured: state.configured,
          authStatus: { configured: state.configured && state.authenticated },
          capabilities: {
            mcpServers: true,
            systemPrompt: true,
            claudeSettings: true,
            customProviders: true,
          },
        });
      if (path === "/auth/methods")
        return Response.json([{ id: "apiKey", fields: [{ key: "apiKey", type: "secret" }] }]);
      if (path === "/setup") {
        if (request.method === "POST") state.setupRunning = true;
        return Response.json({
          started: true,
          running: state.setupRunning,
          ok: state.configured,
          steps: [],
        });
      }
      if (path === "/auth/begin") return Response.json({ method: "apiKey", status: "needs_input" });
      if (path === "/auth/step") {
        const input = await request.json();
        state.savedKey = input.apiKey;
        await state.onAuthStep();
        if (state.authError) return Response.json({ message: input.apiKey }, { status: 500 });
        state.authenticated = true;
        return Response.json({ method: "apiKey", status: "complete" });
      }
      if (path === "/auth/logout") {
        if (state.logoutError) return new Response("Unavailable", { status: 503 });
        state.savedKey = "";
        state.authenticated = false;
        return Response.json({ configured: false, signedOut: true });
      }
      if (path.startsWith("/providers/")) {
        const id = path.split("/").at(-1)!;
        if (request.method === "PUT") {
          const body = await request.json();
          state.savedKey = body.apiKey;
          state.providers[id] = { ...body, hasKey: !!body.apiKey };
        }
        if (request.method === "DELETE") {
          delete state.providers[id];
          state.savedKey = "";
          return Response.json({});
        }
        return Response.json(state.providers[id]);
      }
      if (path === "/workspace") return Response.json({ projects: state.projects });
      if (path.startsWith("/workspace/projects/")) {
        const { record } = await request.json();
        state.projects.push({ ...record, id: path.split("/").at(-1) });
        return Response.json({});
      }
      if (path === "/workspace/agents/ensure") return Response.json({ agentId: "fixture-agent" });
      if (path === "/bots") {
        if (request.method === "GET") return Response.json(state.bots);
        const bot = await request.json();
        state.bots.push(bot);
        return Response.json({ bot });
      }
      if (/^\/bots\/[^/]+\/chats$/.test(path)) return Response.json(await request.json());
      if (path.startsWith("/chats/") && request.method === "DELETE") {
        state.deleted.push(path.split("/").at(-1)!);
        return Response.json({});
      }
      if (path === "/turns") {
        const turn = (await request.json()) as Turn;
        state.turns.push(turn);
        await state.onTurn(turn);
        const run = { id: crypto.randomUUID(), chatId: turn.chatId!, status: "done" };
        runs.set(run.id, run);
        return Response.json(run);
      }
      const runId = path.split("/")[2]!;
      if (path.endsWith("/stream"))
        return new Response(
          state.events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      if (path.endsWith("/cancel")) {
        state.cancelled.push(runId);
        return Response.json({});
      }
      if (runs.has(runId)) return Response.json(runs.get(runId));
      return new Response(`Fixture route missing: ${path}`, { status: 404 });
    },
  });
  return { state, server };
}

let fixture: ReturnType<typeof runtimeFixture>;
let mcp: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  alice.email = `assistant-${crypto.randomUUID()}@example.test`;
  db.delete(schema.mailAssistantConnection).run();
  db.delete(schema.mailAssistant).run();
  db.delete(schema.mailJob).run();
  db.delete(schema.mailGrant).run();
  fixture = runtimeFixture();
  const app = new Hono().route("/mcp", mailMcpRoutes);
  mcp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  env.MAIL_PUBLIC_URL = `http://127.0.0.1:${mcp.port}`;
  env.MAIL_MINDWIRE_TARGETS = JSON.stringify({
    [mailboxId(alice)]: {
      url: `http://127.0.0.1:${fixture.server.port}`,
      token: hostToken,
      agent: "codex",
      directory: "/isolated-mail",
    },
  });
});
afterEach(() => {
  fixture.server.stop(true);
  mcp.stop(true);
  env.MAIL_PUBLIC_URL = undefined;
  env.MAIL_MINDWIRE_TARGETS = "{}";
});

function mailServer(turn: Turn) {
  return (
    turn.options!.mcpServers as {
      mcpServers: { openship_mail: { url: string; httpHeaders: Record<string, string> } };
    }
  ).mcpServers.openship_mail;
}

describe("published Mindwire SDK mail integration", () => {
  const namespace = "openship-mail-" + "a".repeat(32);
  function mailClient(mailbox = alice) {
    const session = { ...mailbox, name: null, sessionId: "test", expiresAt: new Date(Date.now() + 60_000) };
    return router({ assistant: assistantRouter, ai: aiRouter }).createCaller(buildContext(session));
  }
  async function waitForPreparation() {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if ((await mailClient().assistant.preparation({ provider: "openai" })).ready) return;
      await Bun.sleep(5);
    }
    throw new Error("Mailbox runtime did not finish setup.");
  }
  function clearHosting() {
    for (const id of ["hosted-sending-namespace", "dedicated-mail-namespace"])
      db.delete(schema.mailInstance).where(eq(schema.mailInstance.id, id)).run();
  }

  it.each([sharedHosting, namespace])("blocks Mindwire on standard hosting (%s), including existing grants", async (binding) => {
    const previousLocal = env.MAIL_LOCAL_ASSISTANT;
    const previous = env.MAIL_MINDWIRE_DOCKER_SOCKET;
    try {
      await prepareAssistant(alice, "openai", true);
      await waitForPreparation();
      await configureAssistant(alice, true);
      const assistantGrant = createGrant(alice, { name: "Turn", scopes: ["mail:read"], internal: true, expiresInDays: 1 });
      const external = createGrant(alice, { name: "External", scopes: ["mail:read"], expiresInDays: 1 });
      fixture.state.requests.length = 0;
      env.MAIL_MINDWIRE_DOCKER_SOCKET = "/unused/mail-assistants.sock";
      env.MAIL_LOCAL_ASSISTANT = true;
      expect(bindHostedSending(binding)).toBe(true);
      expect(bindHostedSending("another-namespace", true)).toBe(false);
      const api = mailClient();
      expect(await api.assistant.state()).toMatchObject({
        placement: "standard", configured: false, enabled: false, connection: null, messages: [],
      });
      expect(assistantTarget(mailboxId(alice))).toBeNull();
      for (const request of [
        () => api.assistant.prepare({ provider: "openai" }),
        () => api.assistant.preparation({ provider: "openai" }),
        () => api.assistant.connect({ provider: "openai", apiKey: "test" }),
        () => api.assistant.configure({ enabled: true }),
        () => api.assistant.ask({ prompt: "Read mail" }),
        () => api.ai.compose({ prompt: "Draft" }),
        () => api.ai.generateSearchQuery({ query: "Recent mail" }),
      ]) await expect(request()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(authenticateGrant(assistantGrant.token)).toBeNull();
      expect(authenticateGrant(external.token)?.mailbox.email).toBe(alice.email);
      expect(fixture.state.requests).toHaveLength(0);
    } finally {
      clearHosting();
      env.MAIL_MINDWIRE_DOCKER_SOCKET = previous;
      env.MAIL_LOCAL_ASSISTANT = previousLocal;
    }
  });

  it("selects a VM-local mailbox runtime only after dedicated setup and explicit mailbox opt-in", async () => {
    const previous = env.MAIL_MINDWIRE_DOCKER_SOCKET;
    const previousHost = env.DEFAULT_IMAP_HOST;
    const available = spyOn(embedded, "localAssistantAvailable").mockReturnValue(false);
    const previousMcpUrl = env.MAIL_MINDWIRE_MCP_URL;
    const legacy = spyOn(assistantRuntime, "connect");
    try {
      env.MAIL_MINDWIRE_DOCKER_SOCKET = undefined;
      env.DEFAULT_IMAP_HOST = alice.imapHost;
      expect(bindHostedSending(namespace, true)).toBe(true);
      const api = mailClient();
      expect(await api.assistant.availability()).toEqual({ placement: "dedicated", permitted: true, configured: false, enabled: false });
      await expect(api.assistant.prepare({ provider: "openai" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      env.MAIL_MINDWIRE_DOCKER_SOCKET = "/unused/host.sock";
      env.MAIL_MINDWIRE_MCP_URL = "https://other.example.test/mcp";
      available.mockReturnValue(true);
      expect(await api.assistant.availability()).toEqual({ placement: "dedicated", permitted: true, configured: true, enabled: false });
      const previousMailbox = { ...alice, imapHost: "previous.example.test" };
      const stale = mailClient(previousMailbox);
      expect(await stale.assistant.state()).toMatchObject({ permitted: false, configured: false, messages: [] });
      await expect(stale.assistant.prepare({ provider: "openai" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      const staleGrant = createGrant(previousMailbox, { name: "Previous turn", scopes: ["mail:read"], internal: true, expiresInDays: 1 });
      expect(authenticateGrant(staleGrant.token)).toBeNull();
      await expect(api.assistant.connect({
        provider: "custom", model: "test", baseUrl: "https://unapproved.example.test/v1", apiKey: "test",
      })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await api.assistant.preparation({ provider: "openai" })).toMatchObject({ ready: true });
      expect(legacy).not.toHaveBeenCalled();
      expect(await api.assistant.prepare({ provider: "openai" })).toMatchObject({ ready: true, running: false });
      expect(await api.assistant.connect({ provider: "openai", apiKey: "fixture-key" })).toEqual({ ok: true });
      expect(await api.assistant.state()).toMatchObject({ enabled: true, allowSend: false });
      expect(legacy).not.toHaveBeenCalled();
      expect(embedded.mailboxProvider(mailboxId(bob))).toBeNull();
      expect(JSON.stringify(await api.assistant.state())).not.toContain("fixture-key");
      expect(embedded.mailboxProvider(mailboxId(alice))?.apiKey).toBe("fixture-key");
      expect(assistantState(bob).enabled).toBe(false);
      expect(assistantTarget(mailboxId(bob))).toEqual({ localOwner: mailboxId(bob) });
      const consent = db.select().from(schema.mailAssistant).where(eq(schema.mailAssistant.mailboxId, mailboxId(alice))).get()!;
      const grant = createGrant(alice, { name: "Turn", scopes: ["mail:read"], internal: true, expiresInDays: 5 / 1440, parentId: consent.consentGrant! });
      const unbound = createGrant(alice, { name: "Old runtime", scopes: ["mail:read"], internal: true, expiresInDays: 1 });
      expect(authenticateGrant(unbound.token)).toBeNull();
      expect(authenticateGrant(grant.token)?.mailbox.email).toBe(alice.email);
      expect(bindHostedSending(namespace)).toBe(true);
      expect(authenticateGrant(grant.token)).toBeNull();
    } finally {
      clearHosting();
      legacy.mockRestore();
      available.mockRestore();
      env.MAIL_MINDWIRE_MCP_URL = previousMcpUrl;
      env.MAIL_MINDWIRE_DOCKER_SOCKET = previous;
      env.DEFAULT_IMAP_HOST = previousHost;
    }
  });

  it.skipIf(!embedded.localAssistantAvailable())("runs the native SDK against each signed-in mailbox's MCP permissions", async () => {
    const host = env.DEFAULT_IMAP_HOST;
    const previousUrls = env.MAIL_ASSISTANT_PROVIDER_URLS;
    const baseUrl = "https://model.example.test/v1";
    const second = { ...alice, email: "second@example.test" };
    const aliceApi = mailClient(alice).assistant;
    const secondApi = mailClient(second).assistant;
    const calls: { key: string; tools: string[]; messages: string }[] = [];
    const search = spyOn(imapDriver, "listThreads").mockResolvedValue({ threads: [], nextPageToken: null });
    let proposalFunction = "";
    const provider = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== baseUrl + "/responses") throw new Error("Unexpected network request");
      const key = new Headers(init?.headers).get("authorization")!;
      const body = JSON.parse(String(init?.body));
      const functions: { name: string; description: string }[] = body.tools ?? [];
      const tools = functions.map(tool => tool.description.split(" ")[0]!);
      const messages = JSON.stringify(body.input);
      calls.push({ key, tools, messages });
      const firstTurn = calls.filter(call => call.key === key).length === 1;
      const propose = key === "Bearer alice-fixture" && firstTurn;
      const read = key === "Bearer bob-fixture" && firstTurn;
      const direct = key === "Bearer alice-fixture" && messages.includes("Send my update now") &&
        !calls.slice(0, -1).some(call => call.messages.includes("Send my update now"));
      const operation = direct ? "mail_send " : propose ? "mail_prepare_send " : "mail_search ";
      const fn = functions.find(tool => tool.description.startsWith(operation));
      if (propose) proposalFunction = fn!.name;
      const prohibited = messages.includes("Request unavailable tool") &&
        !calls.slice(0, -1).some(call => call.messages.includes("Request unavailable tool"));
      const invoke = propose || read || prohibited || direct;
      const params = read ? { q: "receipts", mailboxId: mailboxId(alice) } :
        { to: ["recipient@example.test"], subject: "Mail action", text: "Test", requestId: crypto.randomUUID() };
      const output = invoke ? [{ type: "function_call", name: prohibited ? proposalFunction : fn?.name,
        call_id: "call_1", arguments: JSON.stringify({ params, userLabel: "Mail action" }) }] : [];
      const events = [
        ...(invoke ? [] : [{ type: "response.output_text.delta", delta: "Finished." }]),
        { type: "response.completed", response: { id: "fixture", status: "completed", output } },
      ];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    });
    try {
      env.DEFAULT_IMAP_HOST = alice.imapHost;
      env.MAIL_ASSISTANT_PROVIDER_URLS = [baseUrl];
      expect(bindHostedSending(namespace, true)).toBe(true);
      for (const [api, apiKey] of [[aliceApi, "alice-fixture"], [secondApi, "bob-fixture"]] as const)
        await api.connect({ provider: "custom", baseUrl, model: "test-mail", apiKey });
      await expect(aliceApi.configure({ mailboxId: mailboxId(second), enabled: true, scopes: ["mail:send-direct"] })).rejects.toThrow("mailbox");
      await aliceApi.configure({ mailboxId: mailboxId(alice), enabled: true, scopes: ["mail:read", "mail:draft", "mail:send"] });
      const answer = await aliceApi.ask({ prompt: "Alice-only: prepare my proposal" });
      expect(answer.tools).toContainEqual(expect.objectContaining({ name: "mail_prepare_send", state: "completed" }));
      expect(await secondApi.ask({ prompt: "List my tools" })).toMatchObject({ text: "Finished." });
      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0]?.[0].user).toBe(second.email);
      expect(calls.filter(call => call.key === "Bearer alice-fixture").length).toBeGreaterThan(1);
      const expected = ["mail_get_draft", "mail_list_drafts", "mail_list_labels", "mail_read", "mail_save_draft", "mail_search", "mail_sender"];
      for (const call of calls) {
        expect(call.tools.sort()).toEqual(call.key === "Bearer alice-fixture" ? ["mail_prepare_send", ...expected].sort() : expected);
        expect(call.messages).not.toContain("osm_");
        if (call.key === "Bearer bob-fixture") expect(call.messages).not.toContain("Alice-only");
      }
      const jobs = db.select().from(schema.mailJob).all();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ mailboxId: mailboxId(alice), state: "approval" });
      const composed = await askAssistant(second, "Help with wording", { compose: true });
      expect(composed.text).toBe("Finished.");
      expect(calls.at(-1)?.tools).toEqual([]);
      expect(calls.at(-1)?.messages).not.toContain("List my tools");
      await expect(secondApi.ask({ prompt: "Request unavailable tool" })).rejects.toMatchObject({ code: "BAD_GATEWAY" });
      expect(db.select().from(schema.mailJob).all()).toHaveLength(1);
      expect((await secondApi.state()).messages).toHaveLength(2);
      await aliceApi.configure({ mailboxId: mailboxId(alice), enabled: true, scopes: ["mail:send-direct"] });
      const sent = await aliceApi.ask({ prompt: "Send my update now" });
      expect(sent.tools).toContainEqual(expect.objectContaining({ name: "mail_send", state: "completed" }));
      expect(calls.at(-1)?.tools.sort()).toEqual(["mail_send", "mail_send_status"]);
      expect(listJobs(alice).items.map(job => job.state).sort()).toEqual(["cancelled", "pending"]);
      await aliceApi.disconnect();
      expect(listJobs(alice).items.every(job => job.state === "cancelled")).toBe(true);
      expect(embedded.mailboxProvider(mailboxId(alice))).toBeNull();
      expect(embedded.mailboxProvider(mailboxId(second))?.apiKey).toBe("bob-fixture");
    } finally {
      provider.mockRestore();
      search.mockRestore();
      clearHosting();
      env.MAIL_ASSISTANT_PROVIDER_URLS = previousUrls;
      env.DEFAULT_IMAP_HOST = host;
    }
  });

  it("uses authenticated tRPC streaming and rejects stale mailboxes and hostile origins before starting a turn", async () => {
    await configureAssistant(alice, true);
    const api = router({ assistant: assistantRouter });
    const app = new Hono().use(
      "/trpc/*",
      trpcServer({
        router: api,
        endpoint: "/trpc",
        createContext: (_, hono) =>
          buildContext(
            {
              ...alice,
              sessionId: "test-session",
              name: null,
              expiresAt: new Date(Date.now() + 60000),
            },
            hono,
          ),
      }),
    );
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    const client = (origin: string) =>
      createTRPCClient<typeof api>({
        links: [
          httpBatchStreamLink({
            url: `http://127.0.0.1:${server.port}/trpc`,
            transformer: superjson,
            headers: { Origin: origin },
          }),
        ],
      });
    try {
      const local = client(`http://127.0.0.1:${server.port}`);
      await expect(
        local.assistant.stream.mutate({ mailboxId: mailboxId(bob), prompt: "Read mail" }),
      ).rejects.toThrow("mailbox has changed");
      await expect(
        local.assistant.cancel.mutate({
          mailboxId: mailboxId(bob),
          requestId: crypto.randomUUID(),
        }),
      ).rejects.toThrow("mailbox has changed");
      await expect(
        client("https://untrusted.test").assistant.stream.mutate({
          mailboxId: mailboxId(alice),
          prompt: "Read mail",
        }),
      ).rejects.toThrow("Origin not allowed");
      expect(fixture.state.turns).toHaveLength(0);
      const stream = await local.assistant.stream.mutate({
        mailboxId: mailboxId(alice),
        prompt: "Check my inbox",
      });
      const events = [];
      for await (const event of stream) events.push(event);
      expect(events[0]).toMatchObject({ type: "started" });
      expect(events.at(-1)).toMatchObject({ type: "done", message: { text: "Hello there" } });
      expect(fixture.state.turns).toHaveLength(1);
    } finally {
      server.stop(true);
    }
  });

  it("streams text and safe mail tool status through the existing controller and encrypted history", async () => {
    await configureAssistant(alice, true);
    fixture.state.events.splice(
      1,
      0,
      {
        type: "tool_use",
        tool: {
          id: "read",
          name: "mcp__openship_mail__mail_read",
          input: { secret: "private-runtime-input" },
        },
      },
      {
        type: "tool_result",
        tool: {
          id: "read",
          name: "mcp__openship_mail__mail_read",
          output: "private-runtime-output",
        },
      },
      { type: "tool_use", tool: { id: "internal", name: "shell", input: "private-command" } },
    );
    const events = [];
    for await (const event of streamAssistant(alice, "Check my inbox")) events.push(event);
    expect(events[0]).toMatchObject({ type: "started" });
    expect(events.filter((event) => event.type === "text").at(-1)).toEqual({
      type: "text",
      text: "Hello there",
    });
    expect(events.filter((event) => event.type === "tool").at(-1)).toEqual({
      type: "tool",
      tool: { id: "read", name: "mail_read", state: "completed" },
    });
    expect(events.at(-1)).toMatchObject({ type: "done", message: { text: "Hello there" } });
    expect(JSON.stringify(events)).not.toContain("private-");
    expect(assistantState(alice).messages).toHaveLength(2);
    expect(assistantState(bob).messages).toHaveLength(0);
    expect(JSON.stringify(db.select().from(schema.mailAssistant).all())).not.toContain(
      "Hello there",
    );
    const token = mailServer(fixture.state.turns[0]!).httpHeaders.Authorization!.slice(7);
    expect(authenticateGrant(token)).toBeNull();
  });

  it("allows only the owner to stop the matching active turn and does not save partial replies", async () => {
    await configureAssistant(alice, true);
    let release!: () => void;
    let entered!: () => void;
    const enteredTurn = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.state.onTurn = async () => {
      entered();
      await blocked;
    };
    const stream = streamAssistant(alice, "Check my inbox");
    const first = await stream.next();
    if (first.done || first.value.type !== "started") throw new Error("Expected an active turn");
    const requestId = first.value.requestId;
    await enteredTurn;
    expect(await cancelAssistant(bob, requestId)).toEqual({ cancelled: false });
    expect(await cancelAssistant(alice, crypto.randomUUID())).toEqual({ cancelled: false });
    expect(await cancelAssistant(alice, requestId)).toEqual({ cancelled: true });
    release();
    await expect(stream.next()).rejects.toThrow("could not complete");
    expect(fixture.state.cancelled).toHaveLength(1);
    expect(assistantState(alice).messages).toHaveLength(0);
    const token = mailServer(fixture.state.turns[0]!).httpHeaders.Authorization!.slice(7);
    expect(authenticateGrant(token)).toBeNull();
    expect(await cancelAssistant(alice, requestId)).toEqual({ cancelled: false });
  });

  it("revokes per-turn access and releases the mailbox when a stream reader disconnects", async () => {
    await configureAssistant(alice, true);
    let release!: () => void;
    let entered!: () => void;
    const enteredTurn = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.state.onTurn = async () => {
      entered();
      await blocked;
    };
    const stream = streamAssistant(alice, "Read my mail");
    await stream.next();
    await enteredTurn;
    const closed = stream.return();
    release();
    await closed;
    expect(fixture.state.cancelled).toHaveLength(1);
    expect(assistantState(alice).messages).toHaveLength(0);
    fixture.state.onTurn = async () => {};
    await expect(askAssistant(alice, "Try again")).resolves.toMatchObject({ text: "Hello there" });
  });

  it("prepares AI only on request and reports progress without granting mailbox access", async () => {
    fixture.state.configured = false;
    expect(await prepareAssistant(alice, "openai")).toMatchObject({ ready: false, running: false });
    expect(fixture.state.requests).toHaveLength(0);
    expect(await prepareAssistant(alice, "openai", true)).toMatchObject({
      ready: false,
      running: true,
    });
    expect(assistantState(alice).enabled).toBe(false);
    expect(db.select().from(schema.mailGrant).all()).toHaveLength(0);
    fixture.state.configured = true;
    fixture.state.setupRunning = false;
    await waitForPreparation();
    expect(await prepareAssistant(bob, "openai")).toMatchObject({ ready: false, running: false });
  });
  it("connects an AI key through native auth, scopes metadata to its mailbox and disconnects", async () => {
    fixture.state.authenticated = false;
    const key = "test-only-provider-key";
    await connectAssistant(alice, { provider: "openai", apiKey: key, model: "" });
    expect(fixture.state.savedKey).toBe(key);
    expect(assistantState(alice).enabled).toBe(true);
    expect(assistantState(alice).allowSend).toBe(false);
    expect(assistantState(alice).connection?.name).toBe("OpenAI");
    expect(assistantState(bob).connection).toBeNull();
    expect(JSON.stringify(db.select().from(schema.mailAssistantConnection).all())).not.toContain(
      key,
    );
    expect(JSON.stringify(assistantState(alice))).not.toContain(key);
    await disconnectAssistant(bob);
    expect(fixture.state.savedKey).toBe(key);
    await disconnectAssistant(alice);
    expect(fixture.state.savedKey).toBe("");
    expect(assistantState(alice).enabled).toBe(false);
    expect(assistantState(alice).connection).toBeNull();
  });

  it("uses the registered custom provider without requiring a native account and removes its key", async () => {
    fixture.state.authenticated = false;
    await connectAssistant(alice, {
      provider: "custom",
      apiKey: "custom-test-key",
      model: "model-1",
      baseUrl: "https://ai.example.test/v1",
      name: "Private AI",
    });
    expect(assistantState(alice).connection?.model).toBe("openship-mail/model-1");
    expect(assistantState(alice).enabled).toBe(true);
    await askAssistant(alice, "Hello");
    expect(fixture.state.turns[0]?.options?.settings?.model).toBe("openship-mail/model-1");
    await disconnectAssistant(alice);
    expect(Object.keys(fixture.state.providers)).toHaveLength(0);
  });

  it("does not expose provider errors or leave permission enabled after a failed connection", async () => {
    fixture.state.authError = true;
    await expect(
      connectAssistant(alice, {
        provider: "openai",
        apiKey: "sensitive-key-in-upstream-error",
        model: "",
      }),
    ).rejects.toThrow("Could not connect");
    expect(fixture.state.savedKey).toBe("");
    expect(assistantState(alice).enabled).toBe(false);
    expect(assistantState(alice).connection).toBeNull();
    expect(db.select().from(schema.mailGrant).all()).toHaveLength(0);
  });

  it("rejects credential-bearing and non-HTTPS custom URLs before touching a runtime", async () => {
    for (const baseUrl of [
      "http://example.test/v1",
      "https://user:pass@example.test/v1",
      "https://example.test/v1?key=secret",
    ]) {
      await expect(
        connectAssistant(alice, { provider: "custom", apiKey: "key", model: "m", baseUrl }),
      ).rejects.toThrow("HTTPS");
    }
    expect(fixture.state.requests).toHaveLength(0);
  });

  it("cancels provider setup without allowing a late connection to re-enable mail access", async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.state.onAuthStep = async () => {
      entered();
      await waiting;
    };
    const connect = connectAssistant(alice, {
      provider: "openai",
      apiKey: "cancelled-key",
      model: "",
    });
    await started;
    await disconnectAssistant(alice);
    await expect(
      connectAssistant(alice, { provider: "openai", apiKey: "new-key", model: "" }),
    ).rejects.toThrow("in progress");
    release();
    await expect(connect).rejects.toThrow("cancelled");
    expect(fixture.state.savedKey).toBe("");
    expect(assistantState(alice).enabled).toBe(false);
    expect(assistantState(alice).busy).toBe(false);
    expect(assistantState(alice).connection).toBeNull();
  });

  it("keeps a failed key cleanup retryable while revoking mailbox access immediately", async () => {
    await connectAssistant(alice, { provider: "openai", apiKey: "saved-key", model: "" });
    fixture.state.logoutError = true;
    await expect(disconnectAssistant(alice)).rejects.toThrow("Mail access is off");
    expect(assistantState(alice).enabled).toBe(false);
    expect(assistantState(alice).connection?.name).toBe("OpenAI");
    fixture.state.logoutError = false;
    await disconnectAssistant(alice);
    expect(assistantState(alice).connection).toBeNull();
    expect(fixture.state.savedKey).toBe("");
  });

  it("does no runtime work on page reads and never inherits another mailbox host or history", async () => {
    expect(assistantState(alice).configured).toBe(true);
    expect(assistantState(bob).configured).toBe(false);
    expect(fixture.state.requests).toHaveLength(0);
    await expect(configureAssistant(bob, true)).rejects.toThrow("assigned to this mailbox");
    await configureAssistant(alice, true);
    const result = await askAssistant(alice, "Help with my inbox");
    expect(result.text).toBe("Hello there");
    expect(assistantState(alice).messages).toHaveLength(2);
    expect(assistantState(bob).messages).toHaveLength(0);
    expect(JSON.stringify(assistantState(alice))).not.toContain(hostToken);
    const token = mailServer(fixture.state.turns[0]!).httpHeaders.Authorization!.slice(7);
    expect(authenticateGrant(token)).toBeNull();
    expect(
      db
        .select()
        .from(schema.mailAssistant)
        .where(eq(schema.mailAssistant.mailboxId, mailboxId(alice)))
        .get()!
        .history.toString(),
    ).not.toContain("Hello");
  });

  it("gates unsupported runtimes and missing provider authentication before enabling", async () => {
    fixture.state.botsVersion = 8;
    await expect(configureAssistant(alice, true)).rejects.toThrow("Update the assigned");
    fixture.state.botsVersion = 9;
    fixture.state.configured = false;
    await expect(configureAssistant(alice, true)).rejects.toThrow("Connect your AI provider");
    expect(assistantState(alice).enabled).toBe(false);
    expect(fixture.state.turns).toHaveLength(0);
  });

  it("requires separate mailbox endpoints and HTTPS outside local development", () => {
    const bindings = JSON.parse(env.MAIL_MINDWIRE_TARGETS);
    bindings[mailboxId(bob)] = bindings[mailboxId(alice)];
    env.MAIL_MINDWIRE_TARGETS = JSON.stringify(bindings);
    expect(() => assistantTarget(mailboxId(alice))).toThrow("own isolated");
    delete bindings[mailboxId(bob)];
    bindings[mailboxId(alice)].url = "http://remote.example.test";
    env.MAIL_MINDWIRE_TARGETS = JSON.stringify(bindings);
    expect(() => assistantTarget(mailboxId(alice))).toThrow("HTTPS");
  });

  it("makes disabling win over an in-flight setup request", async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.state.onHealth = () => {
      entered();
      return waiting;
    };
    const enable = configureAssistant(alice, true);
    await started;
    await configureAssistant(alice, false);
    fixture.state.onHealth = async () => {};
    release();
    const error = await enable.then(
      () => null,
      (error: Error) => error,
    );
    expect(error?.message).toContain("cancelled");
    expect(assistantState(alice).enabled).toBe(false);
    expect(db.select().from(schema.mailGrant).all()).toHaveLength(0);
  });

  it("creates approval-only mail through the real MCP endpoint and keeps owner consent after the turn", async () => {
    await configureAssistant(alice, true, ["mail:read", "mail:draft", "mail:send"]);
    fixture.state.onTurn = async (turn) => {
      const config = mailServer(turn);
      const token = config.httpHeaders.Authorization!.slice(7);
      expect(authenticateGrant(token)?.mailbox.email).toBe(alice.email);
      const response = await fetch(config.url, {
        method: "POST",
        headers: {
          ...config.httpHeaders,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "mail_prepare_send",
            arguments: {
              to: ["recipient@example.test"],
              subject: "Proposal",
              text: "Fixture only",
              approved: true,
            },
          },
        }),
      });
      const body = await response.json();
      expect(body.result.isError).toBeUndefined();
    };
    await askAssistant(alice, "Draft a reply for review");
    expect(listJobs(alice).items[0]?.state).toBe("approval");
    expect(listJobs(bob).items).toHaveLength(0);
    await configureAssistant(alice, false);
    expect(listJobs(alice).items[0]?.state).toBe("cancelled");
  });

  it("limits each turn to the configured tools and queues direct mail under durable consent", async () => {
    await configureAssistant(alice, true, ["mail:send-direct", "mail:delete-drafts"]);
    expect(assistantState(alice).scopes).toEqual(["mail:send-direct", "mail:delete-drafts"]);
    fixture.state.onTurn = async turn => {
      const { url, httpHeaders } = mailServer(turn);
      const call = async (method: string, params = {}) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { ...httpHeaders, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return (await response.json()).result;
      };
      expect((await call("tools/list")).tools.map((tool: { name: string }) => tool.name).sort())
        .toEqual(["mail_delete_draft", "mail_send", "mail_send_status"]);
      const queued = await call("tools/call", { name: "mail_send", arguments: {
        requestId: crypto.randomUUID(), to: ["recipient@example.test"], subject: "Fixture", text: "Hello",
      } });
      expect(queued.isError).toBeUndefined();
    };
    await askAssistant(alice, "Send my message");
    expect(listJobs(alice).items[0]?.state).toBe("pending");
    expect(listJobs(bob).items).toHaveLength(0);
    await configureAssistant(alice, true, ["mail:draft"]);
    expect(listJobs(alice).items[0]?.state).toBe("cancelled");
  });

  it("keeps compose suggestions tool-free and separate from the global conversation", async () => {
    await configureAssistant(alice, true, ["mail:read", "mail:draft", "mail:send"]);
    await askAssistant(alice, "Improve this draft", { compose: true });
    const turn = fixture.state.turns[0]!;
    expect(turn.options!.mcpServers).toEqual({ mcpServers: {} });
    expect(turn.options!.settings).toMatchObject({ permissionMode: "never", sandbox: "read-only" });
    expect(fixture.state.deleted).toContain(turn.chatId!);
    expect(assistantState(alice).messages).toHaveLength(0);
  });

  it("separates Claude built-in tool selection from MCP permissions for chat and compose", async () => {
    const bindings = JSON.parse(env.MAIL_MINDWIRE_TARGETS);
    bindings[mailboxId(alice)].agent = "claude-code";
    env.MAIL_MINDWIRE_TARGETS = JSON.stringify(bindings);
    await configureAssistant(alice, true);
    await askAssistant(alice, "Help with my inbox");
    const chat = fixture.state.turns[0]!;
    expect(chat.options!.settings).toMatchObject({
      permissionMode: "dontAsk",
      allowedTools: "AskUserQuestion",
      allowRules: "mcp__openship_mail__*",
    });
    expect(chat.options!.claudeSettings).toMatchObject({
      disableAllHooks: true,
      permissions: {
        allow: ["mcp__openship_mail__*"],
        deny: ["AskUserQuestion", "mcp__mindwire_desktop__*"],
      },
    });
    const servers = chat.options!.mcpServers as {
      mcpServers: { openship_mail: { type: string; headers: { Authorization: string } } };
    };
    expect(servers.mcpServers.openship_mail.type).toBe("http");
    expect(
      authenticateGrant(servers.mcpServers.openship_mail.headers.Authorization.slice(7)),
    ).toBeNull();
    await askAssistant(alice, "Improve this sentence", { compose: true });
    const compose = fixture.state.turns[1]!;
    expect(compose.options!.mcpServers).toEqual({ mcpServers: {} });
    expect(compose.options!.claudeSettings).toMatchObject({ permissions: { allow: [] } });
    expect(compose.options!.settings!.allowedTools).toBe("AskUserQuestion");
  });

  it("discards a response and revokes access when disabled during a turn", async () => {
    await configureAssistant(alice, true);
    fixture.state.onTurn = async () => {
      await configureAssistant(alice, false);
    };
    await expect(askAssistant(alice, "Read my mail")).rejects.toThrow("could not complete");
    expect(assistantState(alice).messages).toHaveLength(0);
    expect(fixture.state.cancelled).toHaveLength(1);
    const token = mailServer(fixture.state.turns[0]!).httpHeaders.Authorization!.slice(7);
    expect(authenticateGrant(token)).toBeNull();
  });
});
