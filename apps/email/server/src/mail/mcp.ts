import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type Tool,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { registerMailTools } from "./mcp-tools";
import { mailboxAuth } from "./identity";
import { canReadMailboxData } from "../lib/session";
import { mailIssuer } from "./agent-origin";
import { permitsBrowserOrigin } from "../lib/request-origin";
import { createRateLimiter } from "../lib/rate-limit";
import { authenticateGrant, type MailScope } from "./grants";
import { mailToolLabels } from "../lib/mail-permissions";

const requests = createRateLimiter({ windowMs: 60_000, max: 60 });
export function takeMailMcpRequest(owner: string) {
  return requests.hit(owner);
}

export function createMailMcpServer(token: string, resource?: string) {
  const access = authenticateGrant(token, undefined, resource);
  if (!access) throw new TRPCError({ code: "UNAUTHORIZED" });
  const server = new Server(
    { name: "openship-mail", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const tools = new Map<
    string,
    { definition: Tool; run: (input: unknown) => Promise<CallToolResult> }
  >();

  const permitted = (scopes: MailScope[]) => {
    const current = authenticateGrant(token, undefined, resource);
    if (!current || !scopes.every((scope) => current.grant.scopes.includes(scope)))
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Mailbox permission expired or was revoked.",
      });
    return current;
  };

  registerMailTools(
    (name, scope, description, inputSchema, execute, hints) => {
      const scopes = Array.isArray(scope) ? scope : [scope];
      if (!scopes.every((s) => access.grant.scopes.includes(s))) return;
      tools.set(name, {
        definition: {
          name,
          description,
          inputSchema: z.toJSONSchema(inputSchema, { io: "input" }) as Tool["inputSchema"],
          annotations: {
            title: mailToolLabels[name],
            readOnlyHint: false,
            destructiveHint: true,
            openWorldHint: false,
            ...hints,
          },
        },
        run: async (input) => {
          try {
            const { mailbox, grant } = permitted(scopes);
            const args = inputSchema.parse(input);
            if (scopes.includes("mail:newsletters") || scopes.includes("mail:notifications")) {
              if (!(await canReadMailboxData(mailboxAuth(mailbox).imap)))
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message: "Mailbox access is no longer valid.",
                });
              // A hosted IMAP probe may outlive the grant. Recheck before any synchronous write.
              permitted(scopes);
            }
            const result = await execute(mailbox, args, grant.id);
            // Withhold data if consent changed during an asynchronous operation.
            permitted(scopes);
            return { content: [{ type: "text", text: JSON.stringify(result ?? { ok: true }) }] };
          } catch (error) {
            const message =
              error instanceof TRPCError
                ? error.message
                : error instanceof z.ZodError
                  ? "Invalid input. Check " +
                    error.issues
                      .slice(0, 3)
                      .map((issue) => issue.path.join(".") || "tool arguments")
                      .join(", ") +
                    "."
                  : "The mailbox operation failed. Check its status in Mail.";
            return { isError: true, content: [{ type: "text", text: message }] };
          }
        },
      });
    },
    (scopes) => {
      const { grant } = permitted(scopes);
      return grant.parentId ?? grant.id;
    },
    resource ? new URL(resource).origin : undefined,
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.values()].map((tool) => tool.definition),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const selected = tools.get(params.name);
    if (!selected) return { isError: true, content: [{ type: "text", text: "Tool not granted." }] };
    return selected.run(params.arguments ?? {});
  });
  return server;
}

export const mailMcpRoutes = new Hono();
mailMcpRoutes.all("/", async (c) => {
  c.header("Cache-Control", "no-store");
  const issuer = mailIssuer(c);
  const resource = issuer ? issuer + "/mcp" : undefined;
  if (!permitsBrowserOrigin(c)) {
    return c.json({ error: "Origin not allowed" }, 403);
  }
  const token = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
  const access = token && authenticateGrant(token, undefined, resource);
  if (!access) {
    c.header(
      "WWW-Authenticate",
      issuer
        ? 'Bearer realm="OpenShip Mail", resource_metadata="' +
            issuer +
            '/.well-known/oauth-protected-resource/mcp"'
        : 'Bearer realm="OpenShip Mail"',
    );
    return c.json({ error: "A mailbox agent token is required" }, 401);
  }
  const limit = takeMailMcpRequest(access.grant.mailboxId);
  if (!limit.ok) {
    c.header("Retry-After", String(limit.retryAfter));
    return c.json({ error: "Mailbox request limit reached" }, 429);
  }
  const server = createMailMcpServer(token!, resource);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 1024 * 1024,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw);
  } finally {
    await server.close();
  }
});
