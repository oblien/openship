import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let directory: string;
let server: ReturnType<typeof Bun.spawn>;
let origin: string;
const javascript = 'console.log("asset loaded");';

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "webmail-static-"));
  const client = join(directory, "client");
  await mkdir(join(client, "assets"), { recursive: true });
  await writeFile(join(client, "index.html"), "<!doctype html><title>Mail</title>");
  await writeFile(join(client, "assets/app-AbCd1234.js"), javascript);
  await writeFile(join(client, "assets/style-AbCd1234.css"), "body { color: red; }");
  await writeFile(join(client, "assets/logo.svg"), "<svg></svg>");
  server = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    const { default: app } = await import('./src/main.ts');
    const server = Bun.serve({ ...app, hostname: '127.0.0.1', port: 0 });
    const { env } = await import('./src/env.ts');
    env.MAIL_PUBLIC_URL = server.url.origin;
    console.log('ORIGIN:' + server.url.origin);
  `,
    ],
    {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        NODE_ENV: "production",
        SESSION_ENCRYPTION_KEY: "11".repeat(32),
        BRANDING_ADMIN_TOKEN: "test-only",
        SQLITE_PATH: join(directory, "zero.db"),
        BRANDING_PATH: join(directory, "branding"),
        CLIENT_BUILD_DIR: client,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = server.stdout.getReader();
  let output = "";
  while (!origin) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Webmail server exited before listening: " + output);
    output += new TextDecoder().decode(value);
    origin = /ORIGIN:(http:\/\/[^\s]+)/.exec(output)?.[1] ?? "";
  }
  reader.releaseLock();
});

afterAll(async () => {
  server?.kill();
  await server?.exited;
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("serves fingerprinted assets unchanged with immutable caching", async () => {
  for (const path of ["/assets/app-AbCd1234.js", "/assets/style-AbCd1234.css"]) {
    const response = await fetch(origin + path);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await response.text()).toBe(path.endsWith(".js") ? javascript : "body { color: red; }");
  }
});

it("challenges both MCP paths before the SPA fallback, without redirecting requests", async () => {
  for (const path of ["/mcp", "/mcp/"]) {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(origin + path, { method, redirect: "error" });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        origin + "/.well-known/oauth-protected-resource/mcp",
      );
    }
  }
});

it("keeps normal sign-ins and newsletter links isolated and private", async () => {
  const login = await fetch(origin + "/login");
  expect(login.headers.get("referrer-policy")).toBe("no-referrer");
  expect(login.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  const link = await fetch(origin + "/api/newsletters/unsubscribe/invalid");
  expect(link.status).toBe(404);
  expect(link.headers.get("cache-control")).toBe("no-store");
  expect(link.headers.get("referrer-policy")).toBe("no-referrer");
  expect(link.headers.get("cross-origin-opener-policy")).toBe("same-origin");
});

it("keeps the opener only for validated ChatGPT consent and sign-in documents", async () => {
  const stable = "https://chatgpt.com/connector_platform_oauth_redirect";
  const perClient = "https://chatgpt.com/connector/oauth/test-123";
  const lookalike = "https://chatgpt.com.example.org/connector/oauth/test-123";
  const unrelated = "https://chatgpt.com/other";
  const registration = await fetch(origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [stable, perClient, lookalike, unrelated],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(registration.status).toBe(201);
  const { client_id } = (await registration.json()) as { client_id: string };
  const query = (redirect_uri: string, overrides: Record<string, string> = {}) =>
    "?" +
    new URLSearchParams({
      client_id,
      redirect_uri,
      response_type: "code",
      state: "opaque",
      code_challenge_method: "S256",
      code_challenge: "x".repeat(43),
      resource: origin + "/mcp/",
      ...overrides,
    });
  const policy = "cross-origin-opener-policy";
  for (const path of ["/settings/agents", "/login"]) {
    for (const callback of [stable, perClient]) {
      const response = await fetch(origin + path + query(callback));
      expect(response.headers.get(policy)).toBe("unsafe-none");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    for (const suffix of [
      query(lookalike),
      query(unrelated),
      query("https://chatgpt.com/connector/oauth/unregistered"),
      query(stable, { code_challenge_method: "plain" }),
      query(stable, { resource: origin + "/other" }),
      query(stable, { client_id: "invalid" }),
      query(stable, { state: "" }),
      query(stable, { state: "x".repeat(12000) }),
      query(stable) + "&state=duplicate",
    ]) {
      const response = await fetch(origin + path + suffix);
      expect(response.headers.get(policy)).toBe("same-origin");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  }
  for (const path of ["/settings/agents", "/mail/inbox" + query(stable)]) {
    expect((await fetch(origin + path)).headers.get(policy)).toBe("same-origin");
  }
});

it("does not cache documents, branding, API responses, unhashed files, or missing assets as immutable", async () => {
  for (const path of [
    "/",
    "/index.html",
    "/mail/inbox",
    "/branding.json",
    "/auth/session",
    "/assets/logo.svg",
    "/assets/missing-AbCd1234.js",
  ]) {
    const response = await fetch(origin + path);
    expect(response.headers.get("cache-control")?.includes("immutable") ?? false).toBe(false);
    if (path === "/mail/inbox" || path.includes("missing-")) {
      expect(response.headers.get("cache-control")).toBe("no-cache, must-revalidate");
    }
    await response.arrayBuffer();
  }
});
