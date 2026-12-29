import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { errorReporter, consoleErrorSink, type ErrorEvent } from "@repo/core/diagnostics";

import { GET, PATCH, POST, PUT } from "./route";

const upstreamFetch = vi.fn<typeof fetch>();
const events: ErrorEvent[] = [];

beforeEach(async () => {
  await errorReporter.flush();
  events.length = 0;
  errorReporter.setEnabled(true);
  errorReporter.setSink(batch => { events.push(...batch); });
  vi.stubEnv("NEXT_PUBLIC_API_PROXY", "true");
  vi.stubEnv("INTERNAL_API_URL", "http://api:4000");
  vi.stubGlobal("fetch", upstreamFetch);
  upstreamFetch.mockResolvedValue(new Response(null, { status: 401 }));
});

afterEach(async () => {
  await errorReporter.flush();
  errorReporter.setEnabled(false);
  errorReporter.setSink(consoleErrorSink);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  upstreamFetch.mockReset();
});

it("checks Desktop hosts before rewriting to the local API", async () => {
  vi.stubEnv("DEPLOY_MODE", "desktop");
  const read = (host: string) => GET(new NextRequest("http://localhost/api/proxy/api/projects", {
    headers: { host, "x-forwarded-host": "localhost" },
  }), { params: Promise.resolve({ path: ["api", "projects"] }) });
  expect((await read("app.example.org")).status).toBe(403);
  expect(upstreamFetch).not.toHaveBeenCalled();
  expect((await read("localhost:33001")).status).toBe(401);
  expect(upstreamFetch).toHaveBeenCalledTimes(1);
});

const uploadPath = "api/projects/folder/upload/abcdefghijklmnopqrstuv_-";

it("streams folder uploads larger than the middleware default without changing their bytes", async () => {
  const bytes = new Uint8Array(51 * 1024 * 1024).fill(117);
  upstreamFetch.mockImplementationOnce(async (_url, init) => {
    expect(new Headers(init?.headers).get("content-length")).toBe(String(bytes.length));
    const received = new Uint8Array(await new Response(init?.body).arrayBuffer());
    expect(createHash("sha256").update(received).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer upload-test");
    return Response.json({ received: received.length });
  });
  const response = await POST(new NextRequest(`https://ops.example.com/api/proxy/${uploadPath}`, {
    method: "POST", headers: { "content-length": String(bytes.length), authorization: "Bearer upload-test", "Content-Type": "application/gzip" }, body: bytes,
  }), { params: Promise.resolve({ path: uploadPath.split("/") }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ received: bytes.length });
});

it.each([
  ["POST", uploadPath, "300000000", true],
  ["POST", uploadPath, "300000001", false],
  ["POST", uploadPath, "1e5", false],
  ["POST", uploadPath.slice(0, -1), "100", false],
  ["POST", uploadPath + "x", "100", false],
  ["POST", uploadPath + "/scan", "100", false],
  ["PUT", uploadPath, "100", false],
  ["PUT", "api/actions/runtime/objects/1", "67108864", true],
  ["PATCH", "api/actions/runtime/objects/1", "67108865", false],
  ["POST", "api/actions/runtime/objects/1", "100", false],
] as const)("bounds forwarded lengths for %s %s (%s)", async (method, path, length, forwarded) => {
  const handler = { POST, PUT, PATCH }[method];
  await handler(new NextRequest(`https://ops.example.com/api/proxy/${path}`, {
    method, headers: { "content-length": length }, body: "bytes",
  }), { params: Promise.resolve({ path: path.split("/") }) });
  const headers = new Headers(upstreamFetch.mock.calls[0]![1]?.headers);
  expect(headers.get("content-length")).toBe(forwarded ? length : null);
});

it("correlates proxy network failures without logging credentials or request contents", async () => {
  upstreamFetch.mockRejectedValueOnce(Object.assign(new Error("Connection refused"), {
    code: "ECONNREFUSED", headers: { authorization: "private-proxy-token-913" },
  }));
  const response = await GET(new NextRequest("https://ops.example.com/api/proxy/api/projects?token=private-proxy-token-913"), {
    params: Promise.resolve({ path: ["api", "projects"] }),
  });
  expect(response.status).toBe(502);
  const requestId = response.headers.get("X-Request-ID");
  expect(requestId).toBeTruthy();
  expect(new Headers(upstreamFetch.mock.calls[0]![1]?.headers).get("X-Request-ID")).toBe(requestId);
  await errorReporter.flush();
  expect(events[0]).toMatchObject({ context: { requestId, statusCode: 502 } });
  expect(JSON.stringify(events)).not.toContain("private-proxy-token-913");
});

it("preserves the API's own response reference and does not duplicate its recorded failure", async () => {
  upstreamFetch.mockResolvedValueOnce(new Response(null, { status: 403, headers: { "X-Request-ID": "api-reference" } }));
  const response = await GET(new NextRequest("https://ops.example.com/api/proxy/api/projects"), {
    params: Promise.resolve({ path: ["api", "projects"] }),
  });
  expect(response.headers.get("X-Request-ID")).toBe("api-reference");
  await errorReporter.flush();
  expect(events).toHaveLength(0);
});

describe("MCP through the dashboard API proxy", () => {
  it.each([
    ["GET", "/api/mcp"],
    ["POST", "/api/mcp"],
    ["GET", "/api/proxy/api/mcp"],
    ["POST", "/api/proxy/api/mcp"],
  ])("preserves the public path for %s %s", async (method, path) => {
    // Next's /api/mcp rewrite selects this handler with the same params as an
    // explicit /api/proxy/api/mcp request, but req.url retains the public URL.
    const request = new NextRequest(`https://ops.example.com${path}?client=desktop`, {
      method,
      headers: { "x-forwarded-uri": "/attacker-supplied-path" },
    });
    const handler = method === "GET" ? GET : POST;

    const response = await handler(request, { params: Promise.resolve({ path: ["api", "mcp"] }) });

    expect(response.status).toBe(401);
    expect(upstreamFetch).toHaveBeenCalledOnce();
    const [url, init] = upstreamFetch.mock.calls[0]!;
    expect(String(url)).toBe("http://api:4000/api/mcp?client=desktop");
    expect(init?.method).toBe(method);
    const headers = new Headers(init?.headers);
    expect(headers.get("x-forwarded-uri")).toBe(path);
    expect(headers.get("x-forwarded-host")).toBe("ops.example.com");
    expect(headers.get("x-forwarded-proto")).toBe("https");
  });

  it.each(["oauth2/authorize", "mcp/authorize"])(
    "forwards browser navigations to %s as HTML so the provider redirects",
    async (path) => {
      // Node fetch rewrites Sec-Fetch-Mode to "cors" upstream, so the proxy
      // must carry the navigation intent in Accept instead.
      const request = new NextRequest(`https://ops.example.com/api/proxy/api/auth/${path}?client_id=x`, {
        headers: {
          accept: "text/html,application/xhtml+xml,application/json;q=0.8",
          "sec-fetch-mode": "navigate",
        },
      });

      await GET(request, { params: Promise.resolve({ path: ["api", "auth", ...path.split("/")] }) });

      const headers = new Headers(upstreamFetch.mock.calls[0]![1]?.headers);
      expect(headers.get("accept")).toBe("text/html");
    },
  );

  it.each([
    ["cors", ["api", "auth", "oauth2", "authorize"]],
    ["navigate", ["api", "projects"]],
  ])("leaves Accept alone for sec-fetch-mode %s outside browser authorize navigations", async (mode, path) => {
    const request = new NextRequest(`https://ops.example.com/api/proxy/${path.join("/")}`, {
      headers: { accept: "application/json", "sec-fetch-mode": mode },
    });

    await GET(request, { params: Promise.resolve({ path }) });

    const headers = new Headers(upstreamFetch.mock.calls[0]![1]?.headers);
    expect(headers.get("accept")).toBe("application/json");
  });
});
