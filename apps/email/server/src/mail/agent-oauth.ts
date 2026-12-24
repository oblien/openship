import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { db, schema } from "../db";
import { safeUrl, mailIssuer } from "./agent-origin";
import { clientIp } from "../lib/client-ip";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import { createRateLimiter } from "../lib/rate-limit";
import { getSession, type SessionContext } from "../lib/session";
import {
  agentName,
  agentScopes,
  createGrant,
  endGrant,
  mailScope,
  newMailToken,
  tokenHash,
  type MailScope,
} from "./grants";
import { mailboxId } from "./identity";

const invalid = () =>
  new TRPCError({
    code: "BAD_REQUEST",
    message: "Invalid or expired connection request. Start again from your agent.",
  });
export const agentAuthorizationQuery = z.string().min(1).max(12000);
const registration = z.object({
  name: agentName,
  redirects: z
    .array(
      z
        .string()
        .max(512)
        .refine((value) => {
          if (!safeUrl(value)) return false;
          const { searchParams } = new URL(value);
          return !["code", "state", "iss", "error"].some((key) => searchParams.has(key));
        }),
    )
    .min(1)
    .max(5),
});

// Public client IDs carry only integrity-protected registration data. No client
// secret, arbitrary URL fetching, or durable rows from unauthenticated requests.
function seal(value: object, context: string) {
  return encryptSecret(JSON.stringify(value), "webmail-mcp/v1/" + context).toString("base64url");
}
function open<T>(value: string, context: string, shape: z.ZodType<T>): T {
  if (!/^[\w-]{1,6000}$/.test(value)) throw invalid();
  try {
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw invalid();
    return shape.parse(JSON.parse(decryptSecret(bytes, "webmail-mcp/v1/" + context)));
  } catch {
    throw invalid();
  }
}

function parameters(raw: string) {
  const params = new URLSearchParams(raw);
  if (params.size !== new Set(params.keys()).size) throw invalid();
  return Object.fromEntries(params);
}

// The two HTTP paths share one advertised audience and one token binding.
function matchesResource(value: string | undefined, resource: string) {
  return value === undefined || value === resource || value === resource + "/";
}

export function reviewAgent(c: Context, query: string) {
  const issuer = mailIssuer(c);
  const p = parameters(query);
  if (
    !issuer ||
    !p.client_id ||
    p.response_type !== "code" ||
    !p.redirect_uri ||
    p.code_challenge_method !== "S256" ||
    !/^[\w-]{43}$/.test(p.code_challenge ?? "") ||
    !matchesResource(p.resource, issuer + "/mcp") ||
    p.prompt === "none"
  )
    throw invalid();
  const client = open(p.client_id, issuer, registration);
  if (!client.redirects.includes(p.redirect_uri)) throw invalid();
  const requested = p.scope?.split(" ").filter((scope) => scope && scope !== "offline_access");
  const scopes = agentScopes.safeParse(requested?.length ? requested : mailScope.options);
  if (!scopes.success) throw invalid();
  return { name: client.name, redirect: p.redirect_uri, scopes: scopes.data };
}

// Registration is public. An arbitrary registered callback must not be able to
// opt out of opener isolation. Validate the same request shown at consent.
export function isChatGptAuthorization(c: Context) {
  const { search } = new URL(c.req.url);
  if (!c.req.query("state") || !agentAuthorizationQuery.safeParse(search).success) return false;
  try {
    const { redirect } = reviewAgent(c, search);
    return (
      redirect === "https://chatgpt.com/connector_platform_oauth_redirect" ||
      /^https:\/\/chatgpt\.com\/connector\/oauth\/[\w-]+$/.test(redirect)
    );
  } catch {
    return false;
  }
}

type Approval = {
  session: string;
  owner: string;
  name: string;
  scopes: MailScope[];
  days: number;
  clientHash: string;
  resource: string;
  redirect: string;
  challenge: string;
  until: number;
};
// One short-lived code per approved request in this single-process webmail
// instance. Never retain passwords or create a grant until the PKCE exchange.
const codes = new Map<string, Approval>();
const approvals = createRateLimiter({ windowMs: 60_000, max: 10 });
export function decideAgent(
  c: Context,
  session: SessionContext,
  input: {
    query: string;
    scopes: MailScope[] | null;
    expiresInDays: number;
  },
) {
  const issuer = mailIssuer(c);
  if (!issuer || c.req.header("Origin") !== issuer) throw invalid();
  const { name, redirect, scopes } = reviewAgent(c, input.query);
  const p = parameters(input.query);
  const back = new URL(redirect);
  if (p.state !== undefined) back.searchParams.set("state", p.state);
  back.searchParams.set("iss", issuer);
  if (!input.scopes) {
    back.searchParams.set("error", "access_denied");
    return back.href;
  }
  const owner = mailboxId(session);
  if (!approvals.hit(owner).ok || codes.size >= 2048)
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Try again in a minute." });
  if (input.scopes.some((scope) => !scopes.includes(scope))) throw invalid();
  const code = randomBytes(32).toString("base64url");
  const digest = tokenHash(code);
  setTimeout(() => codes.delete(digest), 120_000).unref();
  codes.set(digest, {
    session: session.sessionId,
    owner,
    name,
    scopes: input.scopes,
    days: input.expiresInDays,
    clientHash: tokenHash(p.client_id!),
    resource: issuer + "/mcp",
    redirect,
    challenge: p.code_challenge!,
    until: Date.now() + 120_000,
  });
  back.searchParams.set("code", code);
  return back.href;
}

const hour = 3600_000;
function tokens(
  id: string,
  owner: string,
  clientHash: string,
  resource: string,
  until: number,
  scopes: string[],
) {
  const refresh = seal({ id, owner, clientHash }, "refresh/" + resource);
  const accessUntil = Math.min(Date.now() + hour, until);
  return {
    binding: { clientHash, resource, accessUntil, refreshHash: tokenHash(refresh) },
    response: {
      token_type: "Bearer",
      refresh_token: refresh,
      scope: scopes.join(" "),
      expires_in: Math.floor((accessUntil - Date.now()) / 1000),
    },
  };
}

async function exchange(p: Record<string, string>, resource: string) {
  const digest = tokenHash(p.code ?? "");
  const request = codes.get(digest);
  if (
    !request ||
    request.until <= Date.now() ||
    request.resource !== resource ||
    request.clientHash !== tokenHash(p.client_id!) ||
    request.redirect !== p.redirect_uri ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier ?? "")
  )
    throw invalid();
  const challenge = createHash("sha256").update(p.code_verifier!).digest("base64url");
  if (!timingSafeEqual(Buffer.from(request.challenge), Buffer.from(challenge))) throw invalid();
  codes.delete(digest);
  const session = await getSession(request.session);
  if (!session || mailboxId(session) !== request.owner || request.until <= Date.now())
    throw invalid();
  const id = randomUUID();
  const { binding, response } = tokens(
    id,
    request.owner,
    request.clientHash,
    resource,
    Date.now() + hour,
    request.scopes,
  );
  const grant = createGrant(session, {
    name: request.name,
    scopes: request.scopes,
    expiresInDays: request.days,
    browserGrant: { id, binding },
  });
  return { ...response, access_token: grant.token };
}

function refresh(p: Record<string, string>, resource: string) {
  const raw = p.refresh_token ?? "";
  const { id, owner, clientHash } = open(
    raw,
    "refresh/" + resource,
    z.object({ id: z.uuid(), owner: z.string(), clientHash: z.string() }),
  );
  if (clientHash !== tokenHash(p.client_id!)) throw invalid();
  const g = schema.mailGrant;
  const row = db
    .select()
    .from(g)
    .where(and(eq(g.id, id), eq(g.mailboxId, owner), isNull(g.revokedAt)))
    .get();
  if (
    !row?.oauth ||
    row.oauth.resource !== resource ||
    row.oauth.clientHash !== clientHash ||
    row.expiresAt <= Date.now()
  )
    throw invalid();
  if (row.oauth.refreshHash !== tokenHash(raw)) {
    // A previously issued refresh token was reused. Invalidate the whole connection.
    endGrant(owner, id);
    throw invalid();
  }
  if (p.scope && p.scope !== row.scopes.join(" ")) throw invalid();
  const { binding, response } = tokens(id, owner, clientHash, resource, row.expiresAt, row.scopes);
  const token = newMailToken();
  const result = db
    .update(g)
    .set({ tokenHash: tokenHash(token), oauth: binding })
    .where(and(eq(g.id, id), eq(g.tokenHash, row.tokenHash), isNull(g.revokedAt)))
    .returning({ id: g.id })
    .get();
  if (!result) throw invalid();
  return { ...response, access_token: token };
}

const limits = createRateLimiter({ windowMs: 60_000, max: 120 });
export const agentOAuthRoutes = new Hono();
for (const path of [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/mcp/",
]) {
  agentOAuthRoutes.get(path, (c) => {
    const issuer = mailIssuer(c);
    if (!issuer) return c.notFound();
    return c.json({
      resource: issuer + "/mcp",
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: mailScope.options,
    });
  });
}
agentOAuthRoutes.get("/.well-known/oauth-authorization-server", (c) => {
  const issuer = mailIssuer(c);
  if (!issuer) return c.notFound();
  return c.json({
    issuer,
    authorization_endpoint: issuer + "/settings/agents",
    authorization_response_iss_parameter_supported: true,
    registration_endpoint: issuer + "/oauth/register",
    token_endpoint: issuer + "/oauth/token",
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    scopes_supported: mailScope.options,
  });
});
agentOAuthRoutes.use("/oauth/*", bodyLimit({ maxSize: 16384 }), async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (!mailIssuer(c)) return c.notFound();
  if (!limits.hit(clientIp(c)).ok) return c.json({ error: "temporarily_unavailable" }, 429);
  await next();
});
agentOAuthRoutes.post("/oauth/register", async (c) => {
  try {
    if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
      throw invalid();
    const meta = OAuthClientMetadataSchema.parse(await c.req.json());
    if (meta.token_endpoint_auth_method && meta.token_endpoint_auth_method !== "none")
      throw invalid();
    const record = registration.parse({
      name: meta.client_name ?? "MCP client",
      redirects: meta.redirect_uris,
    });
    const client_id = seal(record, mailIssuer(c)!);
    if (client_id.length > 6000) throw invalid();
    return c.json(
      {
        client_id,
        client_name: record.name,
        redirect_uris: record.redirects,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
    );
  } catch {
    return c.json({ error: "invalid_client_metadata" }, 400);
  }
});
agentOAuthRoutes.post("/oauth/token", async (c) => {
  try {
    if (
      c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/x-www-form-urlencoded"
    )
      throw invalid();
    const p = parameters(await c.req.text());
    const resource = mailIssuer(c)! + "/mcp";
    if (!p.client_id || p.client_secret || !matchesResource(p.resource, resource)) throw invalid();
    if (p.grant_type === "authorization_code") return c.json(await exchange(p, resource));
    if (p.grant_type === "refresh_token") return c.json(refresh(p, resource));
    return c.json({ error: "unsupported_grant_type" }, 400);
  } catch {
    return c.json({ error: "invalid_grant" }, 400);
  }
});
