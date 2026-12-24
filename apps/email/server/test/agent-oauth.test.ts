import { Database } from "bun:sqlite";
import { bootstrapSchema } from "../src/db/bootstrap";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { Context, Hono } from "hono";
import { eq } from "drizzle-orm";
import { buildContext } from "../src/ctx";
import { db, schema } from "../src/db";
import { env } from "../src/env";
import { saveSession, getSession, deleteSession, type SessionContext } from "../src/lib/session";
import { mailPermissions, mailToolLabels } from "../src/lib/mail-permissions";
import { mcpRequest } from "./fixtures/mail-mcp";
import { agentOAuthRoutes } from "../src/mail/agent-oauth";
import { authenticateGrant, createGrant } from "../src/mail/grants";
import { mailboxId } from "../src/mail/identity";
import { mailMcpRoutes } from "../src/mail/mcp";
import { enqueueSend } from "../src/mail/outbox";
import { mailAgentsRouter } from "../src/trpc/routes/mail-agents";

const origin = "https://mail.example.test";
const resource = origin + "/mcp";
const callback = "http://127.0.0.1:4222/callback";
const app = new Hono().route("/", agentOAuthRoutes).route("/mcp", mailMcpRoutes);
const initialUrl = env.MAIL_PUBLIC_URL;
let session: SessionContext;

function caller(user: SessionContext | null = session, source = origin) {
  return mailAgentsRouter.createCaller(
    buildContext(
      user,
      new Context(new Request(origin + "/api/trpc", { headers: { origin: source } })),
    ),
  );
}
beforeEach(async () => {
  env.MAIL_PUBLIC_URL = origin;
  db.delete(schema.mailJob).run();
  db.delete(schema.mailGrant).run();
  const { id } = await saveSession({
    name: "Alex",
    email: "alex@studio.example",
    password: "fixture",
    imapHost: "mail.example.test",
    imapPort: 993,
    smtpHost: "mail.example.test",
    smtpPort: 587,
  });
  session = (await getSession(id))!;
});
afterEach(async () => {
  env.MAIL_PUBLIC_URL = initialUrl;
  await deleteSession(session.sessionId);
  db.delete(schema.mailJob).run();
  db.delete(schema.mailGrant).run();
});

async function begin(scope = "mail:read mail:draft mail:send", serverUrl = resource) {
  let url!: URL, client!: OAuthClientInformationMixed, verifier!: string, saved!: OAuthTokens;
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: {
      redirect_uris: [callback],
      client_name: "Studio",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    clientInformation: () => client,
    saveClientInformation: (value) => {
      client = value;
    },
    tokens: () => saved,
    saveTokens: (value) => {
      saved = value;
    },
    state: () => "opaque",
    redirectToAuthorization: (value) => {
      url = value;
    },
    codeVerifier: () => verifier,
    saveCodeVerifier: (value) => {
      verifier = value;
    },
  };
  const options = {
    serverUrl,
    scope,
    fetchFn: async (input: string | URL | Request, init?: RequestInit) => app.request(input, init),
  };
  expect(await auth(provider, options)).toBe("REDIRECT");
  expect(url.origin + url.pathname).toBe(origin + "/settings/agents");
  const query = url.search;
  const { mailboxId: owner, name, redirect } = await caller().review({ query });
  expect({ owner, name, redirect }).toEqual({
    owner: mailboxId(session),
    name: "Studio",
    redirect: callback,
  });
  const approval = { mailboxId: owner, query, expiresInDays: 7 };
  return {
    approval,
    client_id: client.client_id,
    verifier,
    async exchange(code: string) {
      expect(await auth(provider, { ...options, authorizationCode: code })).toBe("AUTHORIZED");
      return saved;
    },
  };
}

const token = (payload: Record<string, string>) =>
  app.request(origin + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams(payload).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });

it("connects the MCP SDK via discovery, explicit consent and PKCE, then rotates and detects refresh replay", async () => {
  const metadata = await app.request(origin + "/.well-known/oauth-authorization-server");
  expect(await metadata.json()).toMatchObject({
    issuer: origin,
    authorization_response_iss_parameter_supported: true,
  });
  const challenge = await app.request(resource);
  expect(challenge.status).toBe(401);
  expect(challenge.headers.get("www-authenticate")).toContain(
    origin + "/.well-known/oauth-protected-resource/mcp",
  );
  const { approval, client_id, exchange, verifier } = await begin();
  const back = new URL(await caller().authorize({ ...approval, scopes: ["mail:read"] }));
  expect(back.searchParams.get("state")).toBe("opaque");
  expect(back.searchParams.get("iss")).toBe(origin);
  const code = back.searchParams.get("code")!;
  expect((await caller().list()).connections).toHaveLength(0);
  const request = {
    grant_type: "authorization_code",
    code,
    client_id,
    code_verifier: verifier,
    redirect_uri: callback,
    resource,
  };
  for (const change of [
    { resource: origin + "/other" },
    { redirect_uri: callback + "/other" },
    { code_verifier: "x".repeat(50) },
    { client_id: "unregistered" },
  ]) {
    expect((await token({ ...request, ...change })).status).toBe(400);
  }
  const result = await exchange(code);
  expect(result.scope).toBe("mail:read");
  const [connection] = (await caller().list()).connections;
  await expect(
    caller().create({
      mailboxId: mailboxId(session),
      replace: { id: connection!.id, previousScopes: ["mail:read"] },
      scopes: ["mail:read", "mail:send-direct"],
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await token(request)).status).toBe(400);
  expect(authenticateGrant(result.access_token, "mail:read", resource)?.mailbox.email).toBe(
    session.email,
  );
  expect(authenticateGrant(result.access_token, "mail:read", origin + "/other")).toBeNull();
  expect(authenticateGrant(result.access_token, "mail:send", resource)).toBeNull();
  const tools = await app.request(resource, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + result.access_token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(tools.status).toBe(200);
  const body = await tools.text();
  expect(body).toContain("mail_search");
  expect(body).not.toContain("mail_prepare_send");
  const refresh = {
    grant_type: "refresh_token",
    client_id,
    refresh_token: result.refresh_token!,
    resource,
  };
  expect((await token({ ...refresh, client_id: "other" })).status).toBe(400);
  const rotation = await token(refresh);
  expect(rotation.headers.get("Cache-Control")).toContain("no-store");
  const next = (await rotation.json()) as OAuthTokens;
  expect(next.refresh_token).not.toBe(result.refresh_token);
  expect(authenticateGrant(result.access_token, "mail:read", resource)).toBeNull();
  expect(authenticateGrant(next.access_token, "mail:read", resource)).toBeTruthy();
  expect((await token(refresh)).status).toBe(400);
  expect(authenticateGrant(next.access_token, "mail:read", resource)).toBeNull();
  expect((await token({ ...refresh, refresh_token: next.refresh_token! })).status).toBe(400);
});

it("publishes every current mailbox tool only after full OAuth consent", async () => {
  const scopes = mailPermissions.map(({ scope }) => scope);
  const { approval, exchange } = await begin(scopes.join(" "));
  const back = new URL(await caller().authorize({ ...approval, scopes }));
  const { access_token } = await exchange(back.searchParams.get("code")!);
  const tools = await mcpRequest(access_token, "tools/list", {}, {}, origin);
  expect(tools.status).toBe(200);
  const body = await tools.json();
  expect(body.result.tools.map((item: { name: string }) => item.name).sort()).toEqual(
    Object.keys(mailToolLabels).sort(),
  );
  await caller().restrict({
    mailboxId: mailboxId(session),
    id: (await caller().list()).connections[0]!.id,
    scopes: ["mail:newsletters"],
  });
  const restricted = await mcpRequest(access_token, "tools/list", {}, {}, origin);
  expect(
    (await restricted.json()).result.tools.map((item: { name: string }) => item.name).sort(),
  ).toEqual(["mail_get_newsletter", "mail_list_newsletters", "mail_list_subscribers"]);
});

it("rejects unsafe registration and does not derive a public issuer from arbitrary hosts", async () => {
  expect(
    (await app.request("https://unknown.example/.well-known/oauth-authorization-server")).status,
  ).toBe(404);
  for (const uri of [
    "http://example.test",
    "javascript:bad",
    callback + "#other",
    "https://x:y@example.test/cb",
    callback + "?code=foo",
  ]) {
    const response = await app.request(origin + "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [uri] }),
    });
    expect(response.status).toBe(400);
  }
});

it("binds the trailing slash alias to the same mailbox resource through exchange and refresh", async () => {
  const metadata = await app.request(origin + "/.well-known/oauth-protected-resource/mcp/");
  expect(await metadata.json()).toMatchObject({ resource, authorization_servers: [origin] });
  const { approval, client_id, verifier } = await begin("mail:read", resource + "/");
  const params = new URLSearchParams(approval.query);
  expect(params.get("resource")).toBe(resource);
  params.set("resource", resource + "/");
  const back = new URL(
    await caller().authorize({ ...approval, query: params.toString(), scopes: ["mail:read"] }),
  );
  const request = {
    grant_type: "authorization_code",
    client_id,
    code: back.searchParams.get("code")!,
    code_verifier: verifier,
    redirect_uri: callback,
  };
  expect((await token({ ...request, resource: resource + "//" })).status).toBe(400);
  const exchange = await token({ ...request, resource: resource + "/" });
  expect(exchange.status).toBe(200);
  const result = (await exchange.json()) as OAuthTokens;
  const renew = { grant_type: "refresh_token", client_id, refresh_token: result.refresh_token! };
  expect((await token({ ...renew, resource: "https://other.example/mcp/" })).status).toBe(400);
  const refresh = await token({ ...renew, resource });
  expect(refresh.status).toBe(200);
  const renewed = (await refresh.json()) as OAuthTokens;
  expect(authenticateGrant(renewed.access_token, "mail:read", resource)?.mailbox.email).toBe(
    session.email,
  );
});

it("checks callback, challenge, scope, mailbox and active session before granting access", async () => {
  const { approval, client_id, verifier } = await begin("mail:read");
  const input = { ...approval, scopes: ["mail:read" as const] };
  for (const [key, value] of [
    ["redirect_uri", callback + "/wrong"],
    ["code_challenge_method", "plain"],
    ["resource", origin],
    ["resource", resource + "/other"],
    ["scope", "mail:admin"],
  ] as const) {
    const params = new URLSearchParams(approval.query);
    params.set(key, value);
    await expect(caller().review({ query: params.toString() })).rejects.toThrow();
  }
  await expect(caller().review({ query: approval.query + "&state=duplicate" })).rejects.toThrow();
  await expect(caller(null).authorize(input)).rejects.toThrow();
  await expect(caller(session, "https://other.example").authorize(input)).rejects.toThrow();
  await expect(
    caller({ ...session, email: "other@example.test" }).authorize(input),
  ).rejects.toThrow();
  await expect(caller().authorize({ ...approval, scopes: ["mail:draft"] })).rejects.toThrow();
  const denied = new URL(await caller().authorize({ ...approval, scopes: null }));
  expect(denied.searchParams.get("iss")).toBe(origin);
  expect(denied.searchParams.get("state")).toBe("opaque");
  expect(denied.searchParams.get("error")).toBe("access_denied");
  expect(denied.searchParams.has("code")).toBe(false);
  const approved = new URL(await caller().authorize(input));
  await deleteSession(session.sessionId);
  expect(
    (
      await token({
        grant_type: "authorization_code",
        client_id,
        code: approved.searchParams.get("code")!,
        redirect_uri: callback,
        code_verifier: verifier,
      })
    ).status,
  ).toBe(400);
  expect((await caller().list()).connections).toHaveLength(0);
});

it("limits manual tokens to one mailbox and permits only narrowing or revoking external grants", async () => {
  const alice = caller();
  const owner = mailboxId(session);
  const bob = { ...session, email: "bob@example.test" };
  const create = {
    mailboxId: owner,
    name: "Agent",
    expiresInDays: 1,
    scopes: ["mail:read" as const, "mail:send" as const],
  };
  await expect(caller(bob).create(create)).rejects.toThrow();
  await expect(alice.create({ ...create, expiresInDays: 91 })).rejects.toThrow();
  await expect(alice.create({ ...create, scopes: ["mail:read", "mail:read"] })).rejects.toThrow();
  const hidden = createGrant(session, { ...create, internal: true });
  await expect(alice.revoke({ id: hidden.id, mailboxId: owner })).rejects.toThrow();
  const { id, token } = await alice.create(create);
  const target = { id, mailboxId: owner };
  expect(authenticateGrant(token, "mail:read")).toBeTruthy();
  const list = await alice.list();
  expect(list.connections).toHaveLength(1);
  expect(list.connections[0]?.lastUsedAt).toBeGreaterThan(0);
  expect(JSON.stringify(list)).not.toContain(token);
  expect((await caller(bob).list()).connections).toHaveLength(0);
  await expect(
    caller(bob).restrict({ mailboxId: mailboxId(bob), id, scopes: ["mail:read"] }),
  ).rejects.toThrow();
  await expect(caller(bob).revoke({ mailboxId: mailboxId(bob), id })).rejects.toThrow();
  const job = enqueueSend(
    session,
    { from: session.email, message: { to: ["to@example.test"], subject: "Review", text: "Hello" } },
    undefined,
    { grantId: id },
  );
  await alice.restrict({ ...target, scopes: ["mail:read"] });
  expect(
    db.select().from(schema.mailJob).where(eq(schema.mailJob.id, job.messageId)).get()?.state,
  ).toBe("cancelled");
  await expect(alice.restrict({ ...target, scopes: ["mail:send"] })).rejects.toThrow();
  expect(authenticateGrant(token, "mail:send")).toBeNull();
  await alice.revoke(target);
  expect(authenticateGrant(token)).toBeNull();
});

it("keeps privileged grant fields private and never creates a second grant for a malformed replacement", async () => {
  const mailbox = { ...session, email: "manual@example.test" };
  const api = caller(mailbox);
  const input = {
    mailboxId: mailboxId(mailbox),
    name: "Desktop",
    scopes: ["mail:draft" as const],
    internal: true,
    parentId: crypto.randomUUID(),
  };
  const { id, token } = await api.create(input);
  expect(authenticateGrant(token)?.grant).toMatchObject({ id, internal: false, parentId: null });
  const invalid = { ...input, replace: { id: "invalid", previousScopes: input.scopes } };
  await expect(api.create(invalid)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await api.list()).connections).toHaveLength(1);
});

it("adds direct sending only to a fresh token and preserves the connection expiry", async () => {
  const mailbox = { ...session, email: "rotate@example.test" };
  const api = caller(mailbox);
  const owner = mailboxId(mailbox);
  const original = await api.create({
    mailboxId: owner,
    name: "Laptop",
    scopes: ["mail:draft"],
    expiresInDays: 7,
  });
  const [before] = (await api.list()).connections;
  const change = {
    mailboxId: owner,
    replace: { id: original.id, previousScopes: ["mail:draft" as const] },
    scopes: ["mail:draft" as const, "mail:send-direct" as const],
  };
  const target = { mailboxId: owner, id: original.id };
  await expect(api.restrict({ ...target, scopes: change.scopes })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(authenticateGrant(original.token, "mail:send-direct")).toBeNull();
  const updated = await api.create(change);
  expect(updated.id).toBe(original.id);
  expect(authenticateGrant(original.token)).toBeNull();
  expect(authenticateGrant(updated.token, "mail:send-direct")?.mailbox.email).toBe(mailbox.email);
  expect(authenticateGrant(updated.token, "mail:read")).toBeNull();
  await expect(api.create(change)).rejects.toMatchObject({ code: "CONFLICT" });
  const { connections } = await api.list();
  expect(connections).toHaveLength(1);
  expect(connections[0]).toMatchObject({
    id: original.id,
    scopes: change.scopes,
    expiresAt: before!.expiresAt,
  });
  expect(JSON.stringify(connections)).not.toContain(updated.token);
  await api.restrict({ ...target, scopes: ["mail:draft"] });
  expect(authenticateGrant(updated.token, "mail:send-direct")).toBeNull();
  expect(authenticateGrant(updated.token, "mail:draft")).toBeTruthy();
});

it("rejects stale, foreign, revoked and internal connections during token replacement", async () => {
  const mailbox = { ...session, email: "other@example.test" };
  const api = caller(mailbox);
  const input = { name: "Local", scopes: ["mail:read" as const], expiresInDays: 1 };
  const original = createGrant(mailbox, input);
  const target = {
    mailboxId: mailboxId(mailbox),
    replace: { id: original.id, previousScopes: input.scopes },
    scopes: ["mail:send-direct" as const],
  };
  await expect(caller().create(target)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    caller().create({ ...target, mailboxId: mailboxId(session) }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    api.create({ ...target, replace: { id: original.id, previousScopes: ["mail:draft"] } }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const hidden = createGrant(mailbox, { ...input, internal: true });
  await expect(
    api.create({ ...target, replace: { ...target.replace, id: hidden.id } }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(authenticateGrant(original.token, "mail:read")).toBeTruthy();
  await api.revoke({ mailboxId: target.mailboxId, id: original.id });
  await expect(api.create(target)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("only issues direct send access when requested and explicitly selected", async () => {
  const legacy = await begin("mail:send");
  await expect(caller().authorize({ ...legacy.approval, scopes: ["mail:send-direct"] })).rejects.toThrow();
  const requested = await begin("mail:send mail:send-direct mail:delete-drafts");
  const back = new URL(await caller().authorize({ ...requested.approval, scopes: ["mail:send-direct"] }));
  const result = await requested.exchange(back.searchParams.get("code")!);
  expect(result.scope).toBe("mail:send-direct");
  expect(authenticateGrant(result.access_token, "mail:send-direct", resource)?.mailbox.email).toBe(session.email);
  expect(authenticateGrant(result.access_token, "mail:send", resource)).toBeNull();
  expect(authenticateGrant(result.access_token, "mail:delete-drafts", resource)).toBeNull();
});

it("limits access tokens to an hour and never refreshes past mailbox consent", async () => {
  const { approval, client_id, exchange } = await begin();
  const back = new URL(
    await caller().authorize({ ...approval, scopes: ["mail:read", "mail:draft"] }),
  );
  const result = await exchange(back.searchParams.get("code")!);
  const { grant } = authenticateGrant(result.access_token, "mail:read", resource)!;
  expect(grant.oauth!.accessUntil).toBeLessThanOrEqual(Date.now() + 3_600_000);
  db.update(schema.mailGrant)
    .set({ oauth: { ...grant.oauth!, accessUntil: Date.now() - 1 } })
    .where(eq(schema.mailGrant.id, grant.id))
    .run();
  expect(authenticateGrant(result.access_token, "mail:read", resource)).toBeNull();
  await caller().restrict({ mailboxId: grant.mailboxId, id: grant.id, scopes: ["mail:read"] });
  const request = {
    grant_type: "refresh_token",
    client_id,
    refresh_token: result.refresh_token!,
    resource,
  };
  const renewed = (await (await token(request)).json()) as OAuthTokens;
  expect(renewed.scope).toBe("mail:read");
  expect(authenticateGrant(renewed.access_token, "mail:draft", resource)).toBeNull();
  db.update(schema.mailGrant)
    .set({ expiresAt: Date.now() - 1 })
    .where(eq(schema.mailGrant.id, grant.id))
    .run();
  expect(authenticateGrant(renewed.access_token, "mail:read", resource)).toBeNull();
  expect((await token({ ...request, refresh_token: renewed.refresh_token! })).status).toBe(400);
});

it("upgrades existing SQLite grants without reissuing credentials", () => {
  const old = new Database(":memory:");
  try {
    old.exec(
      "CREATE TABLE mail_grant (id TEXT PRIMARY KEY, mailbox_id TEXT, token_hash TEXT, expires_at INTEGER)",
    );
    old.exec("INSERT INTO mail_grant VALUES ('existing','owner','digest',42)");
    old.exec("CREATE TABLE mail_job (mailbox_id TEXT, state TEXT, due_at INTEGER, updated_at INTEGER)");
    old.exec("INSERT INTO mail_job VALUES ('owner', 'approval', 100, 10)");
    old.exec(`CREATE TABLE newsletter_campaign (
      id TEXT PRIMARY KEY, list_id TEXT, state TEXT, created_at INTEGER, next_at INTEGER, lease TEXT
    )`);
    old.exec("INSERT INTO newsletter_campaign (id, state) VALUES ('original', 'scheduled')");
    bootstrapSchema(old);
    bootstrapSchema(old);
    expect(old.query("SELECT state, grant_id FROM newsletter_campaign").get()).toEqual({
      state: "scheduled",
      grant_id: null,
    });
    expect(old.query("SELECT state, direct_send FROM mail_job").get()).toEqual({ state: "approval", direct_send: 0 });
    expect(old.query("SELECT token_hash, last_used_at, oauth FROM mail_grant").get()).toEqual({
      token_hash: "digest",
      last_used_at: null,
      oauth: null,
    });
  } finally {
    old.close();
  }
});
