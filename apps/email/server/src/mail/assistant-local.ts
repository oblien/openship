import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { eq } from "drizzle-orm";
import { db, schema } from "../db";
import { decryptSecret } from "../lib/crypto";
import { env } from "../env";
import { authenticateGrant } from "./grants";
import { safeUrl } from "./agent-origin";
import { usesEmbeddedAssistant } from "./assistant-hosting";
import { createMailMcpServer, takeMailMcpRequest } from "./mcp";

export type MailProvider = {
  provider: "openai" | "anthropic" | "custom";
  apiKey: string;
  model: string;
  baseUrl?: string;
};
export const providerContext = (owner: string) => `mail-assistant:${owner}:provider`;
export function mailboxProvider(owner: string): MailProvider | null {
  const row = db
    .select()
    .from(schema.mailAssistantProvider)
    .where(eq(schema.mailAssistantProvider.mailboxId, owner))
    .get();
  return row ? JSON.parse(decryptSecret(row.secret, providerContext(owner))) : null;
}

type History = { role: "assistant" | "user"; text: string }[];
type GatewayRequest = {
  tools?: { slug: string }[];
  messages: { role: string; content: unknown }[];
};
type Gateway = { stream(request: GatewayRequest & { auth?: object }): AsyncIterable<unknown> };
type Chunk = { type: string; content?: string; result?: { message: { content: string } } };
type Toolset = { id: string; handlers: object; descriptors: readonly unknown[] };
interface NativeSdk {
  createGateway(options: object): Gateway;
  Runtime: new (options: {
    storage: { persistence: "ephemeral" };
    gateway: Gateway;
    tools: { handlers: Record<string, (args: Record<string, unknown>) => Promise<string>> };
  }) => {
    getNativeToolsRegistry(): { getAll(): readonly Toolset[]; register(set: Toolset): void };
    stream(agent: object, input: object): AsyncIterable<Chunk>;
    close(): Promise<void>;
  };
}
// This optional build dependency has its own lock until the native SDK is published.
const requireSdk = createRequire(new URL("../../mindwire/package.json", import.meta.url));
let installed: NativeSdk | null | undefined;
function nativeSdk(): NativeSdk | null {
  if (installed !== undefined) return installed;
  try {
    const sdk = requireSdk("./node_modules/mindwire");
    installed =
      typeof sdk.Runtime?.prototype?.getNativeToolsRegistry === "function" &&
      typeof sdk.Runtime.prototype.stream === "function" &&
      typeof sdk.createGateway === "function"
        ? sdk
        : null;
  } catch {
    installed = null;
  }
  return installed ?? null;
}
export function localAssistantAvailable() {
  return !!nativeSdk();
}

export async function runLocalAssistant(input: {
  owner: string;
  token: string;
  instructions: string;
  prompt: string;
  history: History;
  signal: AbortSignal;
  assertActive(): void;
  onText(text: string): void;
  onTool(tool: { id: string; name: string; state: "running" | "completed" | "failed" }): void;
}) {
  input.assertActive();
  const access = authenticateGrant(input.token);
  if (
    !usesEmbeddedAssistant() ||
    !access?.grant.internal ||
    !access.grant.parentId ||
    access.grant.mailboxId !== input.owner
  )
    throw new Error("Mailbox assistant grant unavailable");
  const sdk = nativeSdk();
  const credential = mailboxProvider(input.owner);
  if (!sdk || !credential) throw new Error("Connect a mailbox AI provider first");
  const { provider, model, apiKey } = credential;
  const baseURL =
    provider === "openai"
      ? "https://api.openai.com/v1"
      : provider === "anthropic"
        ? "https://api.anthropic.com"
        : credential.baseUrl;
  if (!baseURL || (provider === "custom" && !env.MAIL_ASSISTANT_PROVIDER_URLS.includes(baseURL)))
    throw new Error("The selected model endpoint is unavailable");
  const auth = {
    strict: true,
    toolCalling: "native",
    apiKey,
    baseURL,
    connectionId: input.owner,
    protocol: provider === "anthropic" ? "anthropic-messages" : "responses",
  };
  const gateway = sdk.createGateway({});
  // In-process MCP has no HTTP request from which to derive the unsubscribe origin.
  const url =
    env.MAIL_PUBLIC_URL && safeUrl(env.MAIL_PUBLIC_URL) ? new URL(env.MAIL_PUBLIC_URL) : null;
  const server = createMailMcpServer(
    input.token,
    url && url.pathname === "/" && !url.search ? url.origin + "/mcp" : undefined,
  );
  const client = new Client({ name: "webmail", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let runtime: InstanceType<NativeSdk["Runtime"]> | undefined;
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    const handlers = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        async (args: Record<string, unknown>) => {
          input.assertActive();
          if (!takeMailMcpRequest(input.owner).ok) throw new Error("Mailbox request limit reached");
          const id = crypto.randomUUID();
          input.onTool({ id, name: tool.name, state: "running" });
          try {
            const result = await client.callTool({ name: tool.name, arguments: args }, undefined, {
              signal: input.signal,
            });
            input.assertActive();
            if (result.isError || !Array.isArray(result.content))
              throw new Error("Mailbox tool failed");
            input.onTool({ id, name: tool.name, state: "completed" });
            return result.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n");
          } catch {
            input.onTool({ id, name: tool.name, state: "failed" });
            throw new Error("Mailbox tool unavailable");
          }
        },
      ]),
    );
    runtime = new sdk.Runtime({
      storage: { persistence: "ephemeral" },
      tools: { handlers },
      gateway: {
        stream(request) {
          input.assertActive();
          if (request.tools?.some((tool) => !Object.hasOwn(handlers, tool.slug)))
            throw new Error("Unexpected SDK tool grant");
          const messages = [...request.messages];
          const firstUser = messages.findIndex((message) => message.role === "user");
          messages.splice(
            firstUser < 0 ? messages.length : firstUser,
            0,
            ...input.history.map((message) => ({ role: message.role, content: message.text })),
          );
          return gateway.stream({ ...request, auth, messages });
        },
      },
    });
    // The native SDK auto-attaches built-in toolsets. This instance serves one mail grant.
    const registry = runtime.getNativeToolsRegistry();
    for (const { id } of registry.getAll())
      registry.register({ id, handlers: {}, descriptors: [] });
    const agent = {
      id: "mail",
      slug: "mail",
      name: "Mail assistant",
      prompts: input.instructions,
      switches: {},
      model: { provider: provider === "custom" ? "openai" : provider, model },
      tools: tools.map((tool) => ({
        slug: tool.name,
        name: tool.name,
        description: tool.description ?? "",
        input_scheme: tool.inputSchema,
        execution: "server",
      })),
    };
    let text = "";
    for await (const chunk of runtime.stream(agent, {
      session_id: crypto.randomUUID(),
      user_id: input.owner,
      agent_id: agent.id,
      message: input.prompt,
      signal: input.signal,
      context: { orchestration: { maxIterations: 12 } },
    })) {
      input.assertActive();
      if (chunk.type === "error") throw new Error("Model request failed");
      if (chunk.type === "text") text += chunk.content ?? "";
      if (chunk.type === "done") text = chunk.result?.message.content ?? text;
      if (text.length > 64_000) throw new Error("Response exceeded the limit");
      if (chunk.type === "text") input.onText(text);
      if (chunk.type === "done" && text.trim()) return text;
    }
    throw new Error("Incomplete assistant response");
  } finally {
    await Promise.allSettled([client.close(), server.close(), runtime?.close()]);
  }
}
