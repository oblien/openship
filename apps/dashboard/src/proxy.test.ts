import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config, proxy } from "./proxy";

describe("dashboard proxy middleware", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("checks Desktop hosts before page redirects and rendering", () => {
    vi.stubEnv("DEPLOY_MODE", "desktop");
    const page = (host: string) => proxy(new NextRequest("http://localhost/login", { headers: { host } }));
    expect(page("app.example.org").status).toBe(403);
    expect(page("127.0.0.1:33001").status).toBe(200);
  });

  it.each(["/api", "/api/proxy/api/projects/folder/upload/session", "/api/auth/sign-in/email", "/api/mcp"])(
    "does not buffer API request bodies through middleware: %s", (url) => {
      expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(false);
    },
  );
  it.each(["/projects", "/login", "/api-docs"])("still matches page requests: %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(true);
  });
  it("mirrors a valid theme cookie for the initial server render", () => {
    const response = proxy(new NextRequest("https://app.openship.io/login", {
      headers: { cookie: "openship-theme=system:dim", "x-openship-theme": "light:light" },
    }));
    expect(response.headers.get("x-middleware-request-x-openship-theme")).toBe("system:dim");
  });

  it.each([undefined, "dim:dark", "custom:dim", "dim:dim:extra"])(
    "rejects an invalid or absent theme cookie (%s) and a spoofed header", (cookie) => {
      const headers = new Headers({ "x-openship-theme": "dark:dark" });
      if (cookie) headers.set("cookie", `openship-theme=${cookie}`);
      const response = proxy(new NextRequest("https://app.openship.io/login", { headers }));
      expect(response.headers.get("x-middleware-request-x-openship-theme")).toBeNull();
    },
  );

  it("allows unauthenticated access to /accept-invite without redirecting to /login", () => {
    const req = new NextRequest("http://localhost:3001/accept-invite/inv_12345");
    const res = proxy(req);
    expect(res.headers.get("location")).toBeNull();
  });

  it("allows Better Auth's error page without a session", () => {
    const req = new NextRequest(
      "http://localhost:3001/auth/error?error=invalid_client&error_description=Unknown+client",
    );
    const res = proxy(req);

    expect(res.headers.get("location")).toBeNull();
  });

  it("redirects unauthenticated access to private dashboard route to /login", () => {
    const req = new NextRequest("http://localhost:3001/projects");
    const res = proxy(req);
    expect(res.headers.get("location")).toBe("http://localhost:3001/login");
  });

  it("retains the selected app and draft query through login", () => {
    const destination = "/apps/new/open-webui?projectId=proj_draft&deployment=dep_failed";
    const response = proxy(new NextRequest(`https://app.openship.io${destination}`));
    const login = new URL(response.headers.get("location")!);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("returnTo")).toBe(destination);
  });

  it("overwrites a spoofed request path before the session layout reads it", () => {
    const response = proxy(new NextRequest("https://app.openship.io/apps/new/minio", {
      headers: { cookie: "better-auth.session_token=test", "x-pathname-with-search": "//evil.test" },
    }));
    expect(response.headers.get("x-middleware-request-x-pathname-with-search")).toBe("/apps/new/minio");
  });

  it("retains the selected app if the cookie disappears at organization selection", () => {
    const destination = "/apps/new/convex";
    const response = proxy(new NextRequest(`https://app.openship.io/select-organization?${new URLSearchParams({ returnTo: destination })}`));
    expect(new URL(response.headers.get("location")!).searchParams.get("returnTo")).toBe(destination);
  });

  it("retains the landing-page purchase destination through login", () => {
    const destination = "/billing/plans?newServer=1&plan=starter";
    const response = proxy(new NextRequest(`https://app.openship.io${destination}`));
    expect(new URL(response.headers.get("location")!).searchParams.get("returnTo")).toBe(destination);
  });

  it.each([
    "/support?new=1",
    "/billing/payment?organizationId=org_one&workspaceId=ws_one",
    "/billing/overview?organizationId=org_one&workspaceId=ws_one",
    "/billing/manage?organizationId=org_one",
    "/resources?product=email&organizationId=org_one&tab=payment",
    "/resources?product=email&serviceId=managed-mail-one&organizationId=org_one",
  ])("retains the customer email destination %s through login", (destination) => {
    const response = proxy(new NextRequest(`https://app.openship.io${destination}`));
    const login = new URL(response.headers.get("location")!);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("returnTo")).toBe(destination);
  });

  it.each(["/library", "/library/migrate", "/library/migrate?from=railway", "/library/migrate?from=vercel", "/library/migrate?from=server"])(
    "retains the library entry %s through login", (destination) => {
      const response = proxy(new NextRequest(`https://app.openship.io${destination}`));
      const login = new URL(response.headers.get("location")!);
      expect(login.pathname).toBe("/login");
      expect(login.searchParams.get("returnTo")).toBe(destination);
    },
  );

  it("allows checkout to return to the original form without a Cloud session cookie", () => {
    const response = proxy(new NextRequest("https://app.openship.io/cloud-billing/return?desktop=1"));
    expect(response.headers.get("location")).toBeNull();
  });

  it.each([
    "/auth/callback/install?state=install-nonce",
    "/auth/callback/close?error=unable_to_link_account",
    "/auth/callback/github-app?installation_id=42&state=install-nonce",
  ])("lets GitHub callback %s render without a dashboard cookie", (path) => {
    const response = proxy(new NextRequest(`https://app.openship.io${path}`));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-request-x-pathname-with-search")).toBe(path);
  });
});
