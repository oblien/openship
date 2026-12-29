import { describe, expect, it, vi } from "vitest";
import { newServerBillingHref } from "./billing-links";
import { deploySetupHref, parseDeploySource } from "@repo/core";

vi.mock("@/lib/api/urls", () => ({
  getCloudApiOrigin: () => "https://api.openship.io",
  getCloudDashboardUrl: () => "https://app.openship.io",
}));

import {
  buildAuthPageHref,
  computePkceChallenge,
  getPostAuthRedirect,
  validateReturnTo,
  authContinuationHref,
  emailVerificationHref,
} from "./cloud-auth";

it("keeps a repository button's source, branch, referral and destination through auth links", () => {
  const source = parseDeploySource({ repo: "https://github.com/owner/repository", branch: "release/v2" });
  const returnTo = deploySetupHref(source, "server", "AF-COMMUNITY");
  for (const route of ["/login", "/register"] as const) {
    const params = new URLSearchParams({ returnTo });
    const auth = new URL(buildAuthPageHref(route, params), "https://app.openship.io");
    expect(auth.searchParams.get("returnTo")).toBe(returnTo);
    expect(getPostAuthRedirect(auth.searchParams)).toBe(returnTo);
  }
  for (const decoded of ["local:/etc/passwd", "upload:session", "project:existing", "repo:v2:{}", "owner/repo/../extra"]) {
    expect(validateReturnTo(`/deploy/${Buffer.from(decoded).toString("base64url")}`)).toBeNull();
  }
  expect(validateReturnTo(`/deploy/b3duZXIvcmVwbw/../../settings`)).toBeNull();
  expect(validateReturnTo(`//evil.test${returnTo}`)).toBeNull();
});

it("bounds encoded repository continuations without losing a long valid branch", () => {
  const source = parseDeploySource({ repo: `https://github.com/owner/${"repo".repeat(20)}`, branch: `${"a/".repeat(98)}b` });
  const returnTo = deploySetupHref(source, "cloud");
  expect(returnTo.length).toBeGreaterThan(512);
  expect(validateReturnTo(returnTo)).toBe(returnTo);
  expect(validateReturnTo(`${returnTo}&junk=${"a".repeat(2048)}`)).toBeNull();
});

describe("computePkceChallenge", () => {
  it("computes the RFC 7636 S256 example without Web Crypto", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

    await expect(computePkceChallenge(verifier, null)).resolves.toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("matches the Web Crypto implementation", async () => {
    const verifier = "openship-private-lan-pkce-regression-test";

    const native = await computePkceChallenge(verifier, globalThis.crypto.subtle);
    const fallback = await computePkceChallenge(verifier, null);

    expect(fallback).toBe(native);
  });
});

describe("app installation post-auth return", () => {
  const destination = "/apps/new/open-webui?projectId=proj_draft";

  it("preserves custom catalog identifiers without restricting them to bundled app names", () => {
    const returnTo = "/apps/new/Custom_app_42";
    expect(getPostAuthRedirect(new URLSearchParams({ returnTo }))).toBe(returnTo);
  });

  it("keeps the app across login, registration, verification, 2FA and organization selection", () => {
    let href = authContinuationHref("/login", destination);
    href = buildAuthPageHref("/register", new URL(href, "https://app.openship.io").searchParams);
    href = emailVerificationHref("user@example.test", new URL(href, "https://app.openship.io").searchParams);
    expect(getPostAuthRedirect(new URL(href, "https://app.openship.io").searchParams)).toBe(destination);
    for (const route of ["/two-factor", "/select-organization", "/forgot-password", "/reset-password", "/login"] as const) {
      href = buildAuthPageHref(route, new URL(href, "https://app.openship.io").searchParams);
      expect(getPostAuthRedirect(new URL(href, "https://app.openship.io").searchParams)).toBe(destination);
    }
  });

  it.each([
    "https://evil.test/apps/new/minio", "//evil.test/apps/new/minio", "/\\evil.test/apps/new/minio",
    "/apps/new", "/apps/new/", "/apps/new/minio/extra", "/apps/new/minio/../../settings",
    "/apps/new/minio\\..\\settings", "/apps/new/%2e%2e", "/apps/new/%2f%2fevil.test",
    "/apps/new/minio\n", "/settings", "/apps/new/minio" + "?x=" + "x".repeat(512),
  ])("rejects an unsafe or unrelated continuation: %s", (input) => {
    expect(validateReturnTo(input)).toBeNull();
    expect(authContinuationHref("/login", input)).toBe("/login");
  });
});

it("preserves a landing-page plan purchase through login without allowing arbitrary billing routes", () => {
  for (const plan of ["basic", "priority"]) {
    const manage = `/billing/manage?plan=${plan}&interval=annual`;
    expect(validateReturnTo(manage)).toBe(manage);
    expect(validateReturnTo(`${manage}&interval=monthly`)).toBeNull();
  }
  const destination = "/billing/plans?newServer=1&plan=starter&startCheckout=1&checkoutIntent=72e918ec-8d9c-4b81-bf43-7a5790ca239a";
  const login = authContinuationHref("/login", destination);
  const signup = buildAuthPageHref("/register", new URL(login, "https://app.openship.io").searchParams);
  expect(getPostAuthRedirect(new URL(signup, "https://app.openship.io").searchParams)).toBe(destination);
  for (const unsafe of ["//evil.test/billing/plans", "/billing/plans/../../settings", "/billing/plans\\evil.test", "/billing/plans%2fextra", "/billing/payment"])
    expect(validateReturnTo(unsafe)).toBeNull();
});

it("only resumes the ticket form and scoped billing URLs used in customer email", () => {
  for (const path of [
    "/support?new=1", "/billing/payment?organizationId=org_one&workspaceId=ws_two",
    "/resources?product=email&organizationId=org_one",
    "/resources?product=email&serviceId=managed-mail-one&organizationId=org_one&tab=payment",
  ]) {
    const login = new URL(authContinuationHref("/login", path), "https://app.openship.io");
    expect(getPostAuthRedirect(login.searchParams)).toBe(path);
  }
  for (const path of [
    "/support?new=1&next=/settings", "/support?ticket=123",
    "/billing/payment?organizationId=", "/billing/payment?organizationId=a&next=/settings",
    "/billing/manage?organizationId=a%2Fb", "/billing/overview/extra?organizationId=a",
    "/resources?product=email&serviceId=a%2Fb&organizationId=org_one",
    "/resources?product=email&organizationId=org_one&next=/settings",
    "/resources?product=email&organizationId=&tab=payment",
  ]) expect(validateReturnTo(path)).toBeNull();
});

it.each(["monthly", "annual"] as const)("keeps a referral and %s plan through signup, verification and organization selection", (interval) => {
  const destination = newServerBillingHref("team", { planId: "starter", interval, startCheckout: true, referralCode: "AF-PARTNER" });
  let href = authContinuationHref("/login", destination);
  for (const route of ["/register", "/two-factor", "/select-organization"] as const) {
    href = buildAuthPageHref(route, new URL(href, "https://app.openship.io").searchParams);
    expect(getPostAuthRedirect(new URL(href, "https://app.openship.io").searchParams)).toBe(destination);
  }
  href = emailVerificationHref("customer@example.test", new URL(href, "https://app.openship.io").searchParams);
  expect(getPostAuthRedirect(new URL(href, "https://app.openship.io").searchParams)).toBe(destination);
  expect(new URL(destination, "https://app.openship.io").searchParams.get("ref")).toBe("AF-PARTNER");
});

describe("repository library post-auth return", () => {
  it.each(["/library", "/library/migrate", "/library/migrate?from=railway", "/library/migrate?from=vercel", "/library/migrate?from=server"])(
    "preserves %s through the existing auth continuation", (destination) => {
      let href = authContinuationHref("/login", destination);
      for (const route of ["/register", "/two-factor", "/select-organization"] as const) {
        href = buildAuthPageHref(route, new URL(href, "https://app.openship.io").searchParams);
        expect(getPostAuthRedirect(new URL(href, "https://app.openship.io").searchParams)).toBe(destination);
      }
      href = emailVerificationHref("user@example.test", new URL(href, "https://app.openship.io").searchParams);
      expect(getPostAuthRedirect(new URL(href, "https://app.openship.io").searchParams)).toBe(destination);
      expect(new URL(authContinuationHref("/login", href.replace("/verify-email", "/select-organization")), "https://app.openship.io").searchParams.get("returnTo")).toBe(destination);
    },
  );

  it.each(["https://evil.test/library/migrate", "//evil.test/library/migrate", "/library/migrate/../../settings", "/library/migrate\\evil.test", "/library/migrate%2fextra", "/library/migrate-extra", "/library/other"])(
    "does not widen the redirect allowlist to %s", (input) => {
      expect(validateReturnTo(input)).toBeNull();
    },
  );
});

describe("invitation post-auth return", () => {
  const params = (returnTo: string) => new URLSearchParams({ returnTo });

  it("allows only an exact opaque invitation claim path", () => {
    expect(validateReturnTo("/accept-invite/inv_AbC-123")).toBe(
      "/accept-invite/inv_AbC-123",
    );
    expect(validateReturnTo("/accept-invite/../../settings")).toBeNull();
    expect(validateReturnTo("/accept-invite/")).toBeNull();
    expect(validateReturnTo("/accept-invite/inv_1/extra")).toBeNull();
  });

  it("preserves the claim through login/register and returns to it", () => {
    const returnTo = "/accept-invite/inv_AbC-123";
    expect(buildAuthPageHref("/register", params(returnTo))).toBe(
      "/register?returnTo=%2Faccept-invite%2Finv_AbC-123",
    );
    expect(getPostAuthRedirect(params(returnTo))).toBe(returnTo);
  });

  it("still rejects external and protocol-relative redirects", () => {
    expect(validateReturnTo("https://evil.example/accept-invite/inv_1")).toBeNull();
    expect(validateReturnTo("//evil.example/accept-invite/inv_1")).toBeNull();
  });

  it("keeps a billing link's organization through login without permitting arbitrary redirects", () => {
    const returnTo = "/cloud-billing?organizationId=org_one&tab=topups";
    expect(validateReturnTo(returnTo)).toBe(returnTo);
    expect(getPostAuthRedirect(params(returnTo))).toBe(returnTo);
    expect(new URL(buildAuthPageHref("/register", params(returnTo)), "https://dashboard.test").searchParams.get("returnTo")).toBe(returnTo);
    for (const unsafe of ["//evil.test/cloud-billing", "/cloud-billing/../../settings", "/cloud-billing-extra", "/cloud-billing\\evil.test"])
      expect(validateReturnTo(unsafe)).toBeNull();
  });
});

it("preserves a signed MCP query through login and MFA without accepting oversized unrelated destinations", () => {
  const query = new URLSearchParams({
    client_id: "client",
    redirect_uri: "https://client.example/callback",
    scope: "openid profile email offline_access",
    state: "s".repeat(400),
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
    resource: "https://ops.example/api/mcp",
    sig: "signed-query",
    exp: "2000000000",
  });
  const destination = `/mcp/authorize?${query}`;
  expect(destination.length).toBeGreaterThan(512);
  let href = authContinuationHref("/login", destination);
  for (const route of ["/register", "/two-factor", "/login"] as const) {
    href = buildAuthPageHref(route, new URL(href, "https://app.example").searchParams);
    expect(getPostAuthRedirect(new URL(href, "https://app.example").searchParams)).toBe(destination);
  }
  expect(validateReturnTo(`/cloud-authorize?${query}`)).toBeNull();
  expect(validateReturnTo(`/mcp/authorize?state=${"s".repeat(8192)}`)).toBeNull();
});
