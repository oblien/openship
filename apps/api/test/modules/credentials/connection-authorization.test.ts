import { AppError } from "@repo/core";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import publicClient from "../../../../../packages/platform/src/engine/modules/credentials/cloudflare-public-client.json";
import { withKeyedMutex } from "@repo/core";
import type { ExecutionContext } from "@repo/platform";

const h = vi.hoisted(() => ({
  stores: new Map<string, Map<string, string>>(),
  rows: new Map<string, any>(),
  exchange: vi.fn(),
  verify: vi.fn(),
  vm: vi.fn(),
  zones: vi.fn(),
  accounts: vi.fn(),
  scripts: vi.fn(),
  callback: "https://openship.example",
}));
vi.mock("@repo/platform/engine/lib/digitalocean-api", () => ({ digitaloceanRequest: h.zones }));
vi.mock("@repo/platform/engine/lib/cloudflare-api", () => ({ checkCloudflareZoneAccess: h.zones, cloudflareList: h.accounts, cloudflareFetch: h.scripts }));
vi.mock("@repo/adapters", () => ({ Oblien: class { vm = h.vm; } }));
vi.mock("@repo/db", () => ({
  repos: {
    credential: {
      recordVerification: async (row: any, verdict: { reason: string }) => {
        Object.assign(row, { status: "invalid", lastError: verdict.reason });
      },
      nameTaken: async (org: string, provider: string, _selector: unknown, name: string) =>
        [...h.rows.values()].some(
          (row) => row.organizationId === org && row.provider === provider && row.name === name,
        ),
      create: async (row: any) => {
        const value = { ...row, id: `connection-${h.rows.size}` };
        h.rows.set(value.id, value);
        return value;
      },
      remove: async (_org: string, id: string) => h.rows.delete(id),
      findById: async (org: string, id: string) => {
        const row = h.rows.get(id);
        return row?.organizationId === org ? row : undefined;
      },
      update: async (org: string, id: string, patch: any) => {
        const row = h.rows.get(id);
        if (row?.organizationId !== org) return;
        Object.assign(row, patch);
        return row;
      },
    },
  },
}));
vi.mock("@repo/platform/engine/lib/cache-store/index", () => ({
  cacheStore: async (name: string) => {
    const map = h.stores.get(name) ?? new Map();
    h.stores.set(name, map);
    return {
      get: async (key: string) => map.get(key),
      set: async (key: string, value: string) => map.set(key, value),
      delete: async (key: string) => map.delete(key),
    };
  },
}));
vi.mock("@repo/platform/engine/lib/provision-lock", () => ({
  createProvisionLock: (key: string) => ({
    run: (work: () => Promise<unknown>) => withKeyedMutex(key, work),
  }),
}));
vi.mock("@repo/platform/engine/lib/public-url", () => ({
  resolveDashboardPublicUrl: () => h.callback,
}));
vi.mock("@repo/platform/engine/lib/encryption", () => ({
  encrypt: (s: string) => Buffer.from(s).toString("base64"),
  decrypt: (s: string) => Buffer.from(s, "base64").toString(),
}));
vi.mock("@repo/platform/engine/modules/credentials/credential.service", () => ({
  readCredentialSecrets: (row: any) => JSON.parse(row.secretsEnc),
  writeCredentialSecrets: JSON.stringify,
  sanitizeCredential: ({ secretsEnc: _secret, ...row }: any) => row,
}));
vi.mock("@repo/platform/engine/modules/credentials/provider-api", () => ({
  providerJson: h.exchange,
  verifyProviderAccess: h.verify,
}));
import {
  beginConnectionAuthorization,
  completeConnectionAuthorization,
  connectionAuthorizationAvailable,
  getProviderAccess,
  getConnectionAccess,
  revokeCloudflareConnection,
} from "@repo/platform/engine/modules/credentials/connection-authorization";
import { env } from "@repo/platform/engine/config/env";

const ctx = { organizationId: "org", userId: "user", sessionId: "session" } as ExecutionContext;
beforeEach(() => {
  h.stores.clear();
  h.rows.clear();
  vi.clearAllMocks();
  for (const provider of ["RAILWAY", "VERCEL", "OBLIEN", "CLOUDFLARE", "DIGITALOCEAN"]) {
    vi.stubEnv(`OPENSHIP_CONNECTION_${provider}_CLIENT_ID`, "client");
    vi.stubEnv(`OPENSHIP_CONNECTION_${provider}_CLIENT_SECRET`, "client-secret");
  }
  vi.stubEnv("OPENSHIP_CONNECTION_VERCEL_INTEGRATION_SLUG", "openship");
  vi.stubEnv("OPENSHIP_CONNECTION_OBLIEN_POWER", "");
  vi.stubEnv("OPENSHIP_CONNECTION_OBLIEN_FIREWALL_READ", "");
  h.exchange.mockResolvedValue({
    access_token: "access-secret",
    refresh_token: "refresh-secret",
    expires_in: 3600,
  });
  h.verify.mockResolvedValue(undefined);
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("organization platform authorization", () => {
  it.each([false, true])("uses a one-use session/workspace state and PKCE (desktop %s)", async (desktop) => {
    const started = await beginConnectionAuthorization(ctx, {
      provider: "railway",
      name: "Railway",
      desktop,
    });
    expect(started.state.startsWith("desktop.")).toBe(desktop);
    const url = new URL(started.url);
    expect(url.origin).toBe("https://backboard.railway.com");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://openship.example/connections/callback",
    );
    expect(JSON.stringify(started)).not.toContain("client-secret");
    await expect(
      completeConnectionAuthorization(
        { ...ctx, organizationId: "other" },
        { state: started.state, code: "code" },
      ),
    ).rejects.toMatchObject({ code: "CONNECTION_STATE_MISMATCH" });
    await expect(
      completeConnectionAuthorization(
        { ...ctx, sessionId: "other" },
        { state: started.state, code: "code" },
      ),
    ).rejects.toMatchObject({ code: "CONNECTION_STATE_MISMATCH" });
    expect(h.exchange).not.toHaveBeenCalled();
    const row = await completeConnectionAuthorization(ctx, { state: started.state, code: "code" });
    expect(row).toMatchObject({
      organizationId: "org",
      publicFields: { authorization: "oauth", tokenType: "oauth" },
    });
    expect(JSON.stringify(row)).not.toContain("access-secret");
    expect(new URLSearchParams(h.exchange.mock.calls[0][1].body).get("code_verifier")).toBeTruthy();
    await expect(
      completeConnectionAuthorization(ctx, { state: started.state, code: "code" }),
    ).rejects.toMatchObject({ code: "CONNECTION_STATE_EXPIRED" });
    expect(h.exchange).toHaveBeenCalledTimes(1);
  });
  it("connects a Cloudflare zone reader and refreshes only the selected organization's grant", async () => {
    const started = await beginConnectionAuthorization(ctx, {
      provider: "cloudflare",
      name: "Production zones",
    });
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
    expect(url.searchParams.get("scope")).toBe("zone.read offline_access");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    h.exchange.mockResolvedValueOnce({
      access_token: "first-secret",
      refresh_token: "rotate-secret",
      expires_in: 10,
      scope: "zone.read offline_access",
    });
    const row = await completeConnectionAuthorization(ctx, {
      state: started.state,
      code: "cloudflare-code",
    });
    expect(row.provider).toBe("cloudflare");
    expect(JSON.stringify(row)).not.toContain("secret");
    expect(h.zones).toHaveBeenCalledWith("first-secret");
    expect(h.exchange.mock.calls[0][0].href).toBe("https://dash.cloudflare.com/oauth2/token");
    expect(new Headers(h.exchange.mock.calls[0][1].headers).get("Authorization")).toBe(
      "Basic " + Buffer.from("client:client-secret").toString("base64"),
    );
    const isCloudflare = (id: string): id is "cloudflare" => id === "cloudflare";
    await expect(getConnectionAccess("other", row.id, isCloudflare)).rejects.toMatchObject({
      statusCode: 404,
    });
    const refreshed = await getConnectionAccess(ctx.organizationId, row.id, isCloudflare);
    expect(refreshed.secrets.apiToken).toBe("access-secret");
    expect(new URLSearchParams(h.exchange.mock.calls[1][1].body).get("refresh_token")).toBe(
      "rotate-secret",
    );
  });

  it.each(["read", "deploy"] as const)(
    "discovers and pins a single Workers account (%s)",
    async (workerAccess) => {
      const account = { id: "a".repeat(32), name: "Test account" };
      const grant = await beginConnectionAuthorization(ctx, {
        provider: "cloudflare",
        name: "Test",
        workerAccess,
      });
      const scope = new URL(grant.url).searchParams.get("scope")!;
      expect(scope).toContain(
        workerAccess === "deploy" ? "workers-scripts.edit" : "workers-scripts.metadata_read",
      );
      expect(scope).not.toContain("dns.write");
      if (workerAccess === "read") expect(scope).not.toContain(".write");
      h.exchange.mockResolvedValueOnce({
        access_token: "secret",
        refresh_token: "refresh",
        expires_in: 5,
        scope,
      });
      h.accounts.mockResolvedValueOnce([account]);
      h.scripts.mockResolvedValueOnce([]);
      const row = await completeConnectionAuthorization(ctx, { state: grant.state, code: "code" });
      expect(row.publicFields).toEqual({
        authorization: "oauth",
        accountName: account.name,
        accountId: account.id,
        manageDns: "off",
        manageWorkers: workerAccess === "deploy" ? "on" : "off",
        workerAccess,
      });
      expect(h.scripts).toHaveBeenCalledWith(
        "secret",
        "/accounts/" + account.id + "/workers/scripts?per_page=1",
      );
      expect(h.zones).not.toHaveBeenCalled();
      h.exchange.mockResolvedValueOnce({
        access_token: "new",
        refresh_token: "rotated",
        expires_in: 3600,
        scope,
      });
      const access = await getConnectionAccess(
        ctx.organizationId,
        row.id,
        (p): p is "cloudflare" => p === "cloudflare",
      );
      expect(access.secrets.apiToken).toBe("new");
      expect(access.publicFields.accountId).toBe(account.id);
    },
  );

  it("rejects unrelated grants, mixed grants and deployments on a read-only client", async () => {
    const read = { provider: "cloudflare", name: "Test", workerAccess: "read" } as const;
    await expect(
      beginConnectionAuthorization(ctx, { ...read, provider: "railway" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      beginConnectionAuthorization(ctx, { ...read, dnsAccess: "manage" }),
    ).rejects.toMatchObject({ statusCode: 400 });
    vi.stubEnv("OPENSHIP_CLOUDFLARE_WORKER_OAUTH", "read");
    await expect(
      beginConnectionAuthorization(ctx, { ...read, workerAccess: "deploy" }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(h.exchange).not.toHaveBeenCalled();
  });

  it("leaves multiple accounts unbound instead of choosing the first one", async () => {
    const grant = await beginConnectionAuthorization(ctx, {
      provider: "cloudflare",
      name: "Test",
      workerAccess: "deploy",
    });
    h.exchange.mockResolvedValueOnce({
      access_token: "secret",
      refresh_token: "refresh",
      expires_in: 3600,
      scope: "account-settings.read workers-scripts.edit offline_access",
    });
    h.accounts.mockResolvedValueOnce(["a", "b"].map((id) => ({ id: id.repeat(32), name: id })));
    const row = await completeConnectionAuthorization(ctx, { state: grant.state, code: "code" });
    expect(row.publicFields.accountId).toBeUndefined();
    expect(row.publicFields.manageWorkers).toBe("off");
    expect(h.scripts).not.toHaveBeenCalled();
  });

  it("checks account membership again before pinning the chosen ID", async () => {
    const { bindWorkerAccount } =
      await import("@repo/platform/engine/modules/credentials/cloudflare/oauth");
    const team = { id: "b".repeat(32), name: "Team" };
    h.accounts.mockResolvedValueOnce([team]).mockResolvedValueOnce([team]);
    await expect(bindWorkerAccount("token", "deploy", "a".repeat(32))).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.scripts).not.toHaveBeenCalled();
    h.scripts.mockResolvedValueOnce([]);
    await expect(bindWorkerAccount("token", "deploy", team.id)).resolves.toMatchObject({
      accountId: team.id,
      accountName: "Team",
      manageWorkers: "on",
      manageDns: "off",
    });
  });

  it("rejects a read-only grant for deployment and revokes it", async () => {
    const grant = await beginConnectionAuthorization(ctx, {
      provider: "cloudflare",
      name: "Test",
      workerAccess: "deploy",
    });
    h.exchange.mockResolvedValueOnce({
      access_token: "secret",
      refresh_token: "refresh",
      expires_in: 3600,
      scope: "account-settings.read workers-scripts.metadata_read offline_access",
    });
    await expect(
      completeConnectionAuthorization(ctx, { state: grant.state, code: "code" }),
    ).rejects.toMatchObject({ code: "CONNECTION_ACCESS_DENIED" });
    expect(h.exchange.mock.calls[1][0].pathname).toBe("/oauth2/revoke");
    expect(h.rows.size).toBe(0);
  });

  it("authorizes DigitalOcean for DNS and lists domains using the returned credential", async () => {
    const start = await beginConnectionAuthorization(ctx, { provider: "digitalocean", name: "DNS" });
    const grant = "domain:read domain:create domain:update domain:delete";
    expect(new URL(start.url).searchParams.get("scope")).toBe(grant);
    h.exchange.mockResolvedValueOnce({
      access_token: "token", refresh_token: "renew", expires_in: 3600, scope: grant,
      info: { email: "account@example.org", uuid: "private" },
    });
    const row = await completeConnectionAuthorization(ctx, { state: start.state, code: "code" });
    expect(row.provider).toBe("digitalocean");
    expect(row.publicFields).toEqual({ authorization: "oauth", email: "account@example.org" });
    expect(h.zones).toHaveBeenCalledWith("token", "/domains?per_page=1");
    expect(h.exchange.mock.calls[0][0].href).toBe("https://cloud.digitalocean.com/v1/oauth/token");
  });

  it("binds DNS management to explicit Cloudflare consent", async () => {
    const start = await beginConnectionAuthorization(ctx, { provider: "cloudflare", name: "Web DNS", dnsAccess: "manage" });
    expect(new URL(start.url).searchParams.get("scope")).toBe("zone.read dns.write offline_access");
    h.exchange.mockResolvedValueOnce({ access_token: "token", refresh_token: "renew", expires_in: 3600, scope: "zone.read dns.write" });
    const row = await completeConnectionAuthorization(ctx, { state: start.state, code: "code" });
    expect(row.publicFields).toMatchObject({ authorization: "oauth", dnsAccess: "manage" });
  });

  it("revokes a narrowed grant before returning the scope error", async () => {
    const start = await beginConnectionAuthorization(ctx, {
      provider: "cloudflare",
      name: "Zones",
    });
    h.exchange.mockResolvedValueOnce({
      access_token: "access",
      refresh_token: "refresh",
      expires_in: 600,
      scope: "offline_access",
    });
    await expect(
      completeConnectionAuthorization(ctx, { state: start.state, code: "code" }),
    ).rejects.toMatchObject({ code: "CONNECTION_ACCESS_DENIED" });
    expect(h.exchange.mock.calls[1][0].pathname).toBe("/oauth2/revoke");
    expect(new URLSearchParams(h.exchange.mock.calls[1][1].body).get("token")).toBe("refresh");
    expect(h.rows.size).toBe(0);
  });

  it("reports unconfirmed revocation if verification and cleanup both fail", async () => {
    const start = await beginConnectionAuthorization(ctx, {
      provider: "cloudflare",
      name: "Zones",
    });
    h.zones.mockRejectedValueOnce(new Error("temporarily unavailable"));
    h.exchange
      .mockResolvedValueOnce({ access_token: "access", refresh_token: "refresh", expires_in: 60 })
      .mockRejectedValueOnce(new Error("upstream error"));
    await expect(
      completeConnectionAuthorization(ctx, { state: start.state, code: "code" }),
    ).rejects.toMatchObject({ code: "CONNECTION_REVOCATION_PENDING" });
  });

  it("records a definitive rejection while keeping transient refresh failures retryable", async () => {
    const start = await beginConnectionAuthorization(ctx, {
      provider: "cloudflare",
      name: "Zones",
    });
    h.exchange.mockResolvedValueOnce({
      access_token: "access",
      refresh_token: "refresh",
      expires_in: 10,
    });
    const row = await completeConnectionAuthorization(ctx, { state: start.state, code: "code" });
    const resolve = () =>
      getConnectionAccess(ctx.organizationId, row.id, (p): p is "cloudflare" => p === "cloudflare");
    h.exchange.mockRejectedValueOnce(new AppError("Unavailable", 502, "CONNECTION_UNAVAILABLE"));
    await expect(resolve()).rejects.toMatchObject({ statusCode: 502 });
    expect(h.rows.get(row.id).status).toBe("active");
    h.exchange.mockRejectedValueOnce(new AppError("Revoked", 409, "CONNECTION_RECONNECT_REQUIRED"));
    await expect(resolve()).rejects.toMatchObject({ statusCode: 409 });
    expect(h.rows.get(row.id).status).toBe("invalid");
  });

  describe("bundled Cloudflare OAuth registration", () => {
    const original = {
      id: publicClient.clientId,
      mode: env.DEPLOY_MODE,
      cloud: env.CLOUD_MODE,
      callback: h.callback,
    };
    beforeEach(() => {
      vi.stubEnv("OPENSHIP_CONNECTION_CLOUDFLARE_CLIENT_ID", "");
      vi.stubEnv("OPENSHIP_CONNECTION_CLOUDFLARE_CLIENT_SECRET", "");
      publicClient.clientId = "public-fixture";
      env.CLOUD_MODE = false;
      env.DEPLOY_MODE = "desktop";
      h.callback = "http://localhost:3001";
    });
    afterEach(() => {
      publicClient.clientId = original.id;
      env.DEPLOY_MODE = original.mode;
      env.CLOUD_MODE = original.cloud;
      h.callback = original.callback;
    });

    it.each([false, true])(
      "binds exchange, refresh and revocation to the initiating client (desktop %s)",
      async (desktop) => {
        if (desktop) h.callback = "http://127.0.0.1:32567";
        expect(connectionAuthorizationAvailable("cloudflare", desktop)).toBe(true);
        if (desktop) expect(connectionAuthorizationAvailable("cloudflare")).toBe(false);
        const start = await beginConnectionAuthorization(ctx, {
          provider: "cloudflare",
          name: "Domains",
          desktop,
        });
        const params = new URL(start.url).searchParams;
        expect(params.get("client_id")).toBe("public-fixture");
        expect(params.get("scope")).toBe("zone.read offline_access");
        expect(params.get("code_challenge_method")).toBe("S256");
        expect(params.get("redirect_uri")).toBe(
          desktop ? publicClient.desktopRedirectUri : publicClient.browserRedirectUri,
        );
        expect(start.state.startsWith("desktop.")).toBe(desktop);

        // A release update or operator override may arrive while consent is open.
        publicClient.clientId = "new-registration";
        vi.stubEnv("OPENSHIP_CONNECTION_CLOUDFLARE_CLIENT_ID", "hosted");
        vi.stubEnv("OPENSHIP_CONNECTION_CLOUDFLARE_CLIENT_SECRET", "hosted-secret");
        h.exchange.mockResolvedValueOnce({
          access_token: "initial",
          refresh_token: "first-refresh",
          expires_in: 10,
        });
        const row = await completeConnectionAuthorization(ctx, {
          state: start.state,
          code: "one-time",
        });
        const exchange = new URLSearchParams(h.exchange.mock.calls[0][1].body);
        expect(exchange.get("redirect_uri")).toBe(params.get("redirect_uri"));
        expect(
          createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"),
        ).toBe(params.get("code_challenge"));
        expect(row).not.toHaveProperty("secretsEnc");
        const access = await getConnectionAccess(
          ctx.organizationId,
          row.id,
          (id): id is "cloudflare" => id === "cloudflare",
        );
        expect(new URLSearchParams(h.exchange.mock.calls[1][1].body).get("refresh_token")).toBe(
          "first-refresh",
        );
        await revokeCloudflareConnection(
          access.secrets._refreshToken,
          access.secrets._oauthPublicClient,
        );
        expect(h.exchange.mock.calls[2][0].pathname).toBe("/oauth2/revoke");
        expect(new URLSearchParams(h.exchange.mock.calls[2][1].body).get("token")).toBe(
          "refresh-secret",
        );
        for (const [, request] of h.exchange.mock.calls) {
          const form = new URLSearchParams(request.body);
          expect(form.get("client_id")).toBe("public-fixture");
          expect(form.has("client_secret")).toBe(false);
          expect(new Headers(request.headers).has("Authorization")).toBe(false);
        }
      },
    );

    it("requires a release registration and a matching local callback", async () => {
      publicClient.clientId = "";
      expect(connectionAuthorizationAvailable("cloudflare")).toBe(false);
      publicClient.clientId = "public-fixture";
      h.callback = "http://localhost:3002";
      const input = { provider: "cloudflare", name: "Domains" } as const;
      await expect(beginConnectionAuthorization(ctx, input)).rejects.toMatchObject({
        code: "CONNECTION_OAUTH_UNAVAILABLE",
      });
      h.callback = "https://customer.example";
      expect(connectionAuthorizationAvailable("cloudflare")).toBe(false);
      await expect(
        beginConnectionAuthorization(ctx, { ...input, desktop: true }),
      ).rejects.toMatchObject({ code: "CONNECTION_OAUTH_UNAVAILABLE" });
      h.callback = "http://localhost:3001";
      env.CLOUD_MODE = true;
      expect(connectionAuthorizationAvailable("cloudflare")).toBe(false);
    });

    it("revokes the public grant when the zone lookup fails before saving", async () => {
      const start = await beginConnectionAuthorization(ctx, {
        provider: "cloudflare",
        name: "Domains",
      });
      h.zones.mockRejectedValueOnce(new Error("Zone lookup failed"));
      await expect(
        completeConnectionAuthorization(ctx, { state: start.state, code: "one-time" }),
      ).rejects.toThrow("Zone lookup failed");
      const [url, request] = h.exchange.mock.calls[1];
      expect(url.pathname).toBe("/oauth2/revoke");
      expect(new URLSearchParams(request.body).get("client_id")).toBe("public-fixture");
      expect(h.rows.size).toBe(0);
    });
  });

  it("uses one Cloudflare client for independent connections in two workspaces", async () => {
    const team = { ...ctx, organizationId: "team" };
    const grant = { provider: "cloudflare", name: "Production" } as const;
    const first = await beginConnectionAuthorization(ctx, grant);
    const second = await beginConnectionAuthorization(team, grant);
    expect(new URL(first.url).searchParams.get("client_id")).toBe(
      new URL(second.url).searchParams.get("client_id"),
    );
    h.exchange.mockResolvedValueOnce({
      access_token: "workspace-one",
      refresh_token: "refresh-one",
      expires_in: 3600,
    });
    const a = await completeConnectionAuthorization(ctx, { state: first.state, code: "one" });
    h.exchange.mockResolvedValueOnce({
      access_token: "workspace-two",
      refresh_token: "refresh-two",
      expires_in: 3600,
    });
    const b = await completeConnectionAuthorization(team, { state: second.state, code: "two" });
    const accepts = (id: string): id is "cloudflare" => id === "cloudflare";
    expect((await getConnectionAccess(team.organizationId, b.id, accepts)).secrets.apiToken).toBe(
      "workspace-two",
    );
    expect((await getConnectionAccess(ctx.organizationId, a.id, accepts)).secrets.apiToken).toBe(
      "workspace-one",
    );
    await expect(getConnectionAccess(ctx.organizationId, b.id, accepts)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("consumes state even if the token exchange fails ambiguously", async () => {
    const started = await beginConnectionAuthorization(ctx, {
      provider: "railway",
      name: "Railway",
    });
    h.exchange.mockRejectedValueOnce(new Error("network"));
    await expect(
      completeConnectionAuthorization(ctx, { state: started.state, code: "code" }),
    ).rejects.toThrow("network");
    await expect(
      completeConnectionAuthorization(ctx, { state: started.state, code: "code" }),
    ).rejects.toMatchObject({ code: "CONNECTION_STATE_EXPIRED" });
  });
  it("uses Vercel integration grants and preserves the granted team scope", async () => {
    const started = await beginConnectionAuthorization(ctx, { provider: "vercel", name: "Vercel" });
    expect(new URL(started.url).pathname).toBe("/integrations/openship/new");
    h.exchange.mockResolvedValueOnce({ access_token: "integration-secret", team_id: "team-owned" });
    const row = await completeConnectionAuthorization(ctx, { state: started.state, code: "code" });
    expect(row.publicFields.teamId).toBe("team-owned");
    expect(h.exchange.mock.calls[0][0].href).toBe("https://api.vercel.com/v2/oauth/access_token");
  });
  it("marks an expired Cloudflare grant without a refresh token as invalid", async () => {
    h.rows.set("expired", {
      id: "expired",
      organizationId: "org",
      provider: "cloudflare",
      status: "active",
      publicFields: { authorization: "oauth" },
      secretsEnc: JSON.stringify({ apiToken: "expired", _authorization: "oauth", _expiresAt: "1" }),
    });
    await expect(
      getConnectionAccess("org", "expired", (p): p is "cloudflare" => p === "cloudflare"),
    ).rejects.toMatchObject({ code: "CONNECTION_RECONNECT_REQUIRED" });
    expect(h.rows.get("expired").status).toBe("invalid");
    expect(h.exchange).not.toHaveBeenCalled();
  });
  it("serializes rotating refresh tokens and never selects another organization's connection", async () => {
    h.rows.set("existing", {
      id: "existing",
      organizationId: "org",
      provider: "railway",
      status: "active",
      publicFields: { tokenType: "oauth" },
      secretsEnc: JSON.stringify({
        apiToken: "expired",
        _authorization: "oauth",
        _expiresAt: "1",
        _refreshToken: "old-refresh",
      }),
    });
    await expect(getProviderAccess("other", "existing")).rejects.toMatchObject({ statusCode: 404 });
    const [a, b] = await Promise.all([
      getProviderAccess("org", "existing"),
      getProviderAccess("org", "existing"),
    ]);
    expect(a.secrets.apiToken).toBe("access-secret");
    expect(b).toEqual(a);
    expect(h.exchange).toHaveBeenCalledTimes(1);
    const form = new URLSearchParams(h.exchange.mock.calls[0][1].body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("old-refresh");
  });
});

it("binds a purchased VM to its initiating organization, locks its identity across refresh, and exposes no account token", async () => {
  const started = await beginConnectionAuthorization(ctx, { provider: "oblien", name: "Disposable server", setup: "new" });
  const url = new URL(started.url);
  expect(url.origin + url.pathname).toBe("https://api.oblien.com/v2/oauth/authorize");
  expect(url.searchParams.get("setup")).toBe("new");
  expect(url.searchParams.get("scope")).toBe("vm.read vm.runtime");
  expect(url.searchParams.get("resource")).toBe("https://api.oblien.com/v2");
  const token = { access_token: "disposable-access", refresh_token: "disposable-refresh", expires_in: 30, vm_id: "vm-a", scope: "vm.read vm.runtime" };
  h.exchange.mockResolvedValue(token);
  h.vm.mockReturnValue({ get: async () => ({ id: "vm-a", name: "Server A", namespace: null }) });
  const input = { state: started.state, code: "one-time" };
  await expect(completeConnectionAuthorization({ ...ctx, organizationId: "other" }, input)).rejects.toMatchObject({ code: "CONNECTION_STATE_MISMATCH" });
  const saved = await completeConnectionAuthorization(ctx, input);
  expect(saved.name).toBe("Disposable server");
  expect(saved.publicFields).toEqual({ authorization: "oauth", vmId: "vm-a", vmName: "Server A", namespace: "" });
  expect(JSON.stringify(saved)).not.toContain("disposable-access");
  expect(h.vm).toHaveBeenCalledWith("vm-a");
  const accepts = (provider: string): provider is "oblien" => provider === "oblien";
  await expect(getConnectionAccess("other", saved.id, accepts)).rejects.toThrow();
  h.exchange.mockResolvedValueOnce({ ...token, vm_id: "vm-b" });
  await expect(getConnectionAccess(ctx.organizationId, saved.id, accepts)).rejects.toThrow(/authorized VM changed/);
  expect(JSON.parse(h.rows.get(saved.id).secretsEnc)._refreshToken).toBe(token.refresh_token);
  h.exchange.mockResolvedValue({ ...token, access_token: "new-access", expires_in: 900 });
  const [first, second] = await Promise.all([getConnectionAccess(ctx.organizationId, saved.id, accepts), getConnectionAccess(ctx.organizationId, saved.id, accepts)]);
  expect(first.secrets.apiToken).toBe("new-access");
  expect(second.secrets.apiToken).toBe("new-access");
  expect(h.exchange).toHaveBeenCalledTimes(3);
});

it("uses the returned VM permission grant and drops power when the provider narrows a refresh", async () => {
  vi.stubEnv("OPENSHIP_CONNECTION_OBLIEN_POWER", "true");
  const start = await beginConnectionAuthorization(ctx, {provider: "oblien", name: "Build VM"});
  expect(new URL(start.url).searchParams.get("scope")?.split(" ")).toContain("vm.power");
  const token = {access_token: "fixture", refresh_token: "rotating", expires_in: 30, vm_id: "vm-a", scope: "vm.read vm.runtime vm.power"};
  h.exchange.mockResolvedValueOnce(token);
  h.vm.mockReturnValue({get: async () => ({id: "vm-a", namespace: null})});
  const saved = await completeConnectionAuthorization(ctx, {state: start.state, code: "one-time"});
  expect(JSON.parse(h.rows.get(saved.id).secretsEnc)._vmPower).toBe("on");
  h.exchange.mockResolvedValueOnce({...token, expires_in: 900, scope: "vm.read vm.runtime"});
  const refreshed = await getConnectionAccess(ctx.organizationId, saved.id, (kind): kind is "oblien" => kind === "oblien");
  expect(refreshed.secrets._vmPower).toBe("off");
});

it("connects an existing VM by its verified identity with no checkout or account-wide scopes", async () => {
  const started = await beginConnectionAuthorization(ctx, {
    provider: "oblien", name: "Oblien VM 033c52c9-ee8f-4d3a-bceb-5db56db96fcc",
  });
  const url = new URL(started.url);
  expect(url.searchParams.has("setup")).toBe(false);
  expect(url.searchParams.get("scope")).toBe("vm.read vm.runtime");
  h.exchange.mockResolvedValueOnce({
    access_token: "access", refresh_token: "refresh", expires_in: 900,
    vm_id: "vm-a", scope: "vm.read vm.runtime",
  });
  h.vm.mockReturnValue({ get: async () => ({ id: "vm-a", name: "Web server", namespace: null }) });
  const input = { state: started.state, code: "vm-code" };
  const saved = await completeConnectionAuthorization(ctx, input);
  expect(saved.name).toBe("Web server · 6db96fcc");
  expect(saved.publicFields.vmId).toBe("vm-a");
  await expect(completeConnectionAuthorization(ctx, input)).rejects.toMatchObject({code: "CONNECTION_STATE_EXPIRED"});
});

it("requires runtime consent before attaching an Oblien grant", async () => {
  const started = await beginConnectionAuthorization(ctx, { provider: "oblien", name: "Read only" });
  h.exchange.mockResolvedValue({ access_token: "read", refresh_token: "refresh", expires_in: 900, vm_id: "vm-a", scope: "vm.read" });
  await expect(completeConnectionAuthorization(ctx, { state: started.state, code: "read-code" })).rejects.toMatchObject({ code: "SERVER_RUNTIME_CONSENT_REQUIRED" });
  expect(h.vm).not.toHaveBeenCalled();
  expect(h.rows.size).toBe(0);
});

it("revokes an exchanged Oblien grant if the VM identity lookup fails", async () => {
  const start = await beginConnectionAuthorization(ctx, { provider: "oblien", name: "VM" });
  h.exchange.mockResolvedValueOnce({ access_token: "access", refresh_token: "refresh", expires_in: 300,
    scope: "vm.read vm.runtime", vm_id: "vm-a" });
  h.vm.mockReturnValue({ get: async () => { throw new Error("Provider unavailable"); } });
  await expect(completeConnectionAuthorization(ctx, { state: start.state, code: "code" })).rejects.toThrow("Provider unavailable");
  expect(h.exchange.mock.calls[1]?.[0].pathname).toBe("/v2/oauth/revoke");
  expect(h.rows.size).toBe(0);
});


it("registers one public Desktop client for the local callback and binds PKCE to that registration", async () => {
  const { env } = await import("@repo/platform/engine/config/env");
  const previous = { mode: env.DEPLOY_MODE, cloud: env.CLOUD_MODE, callback: h.callback };
  try {
    env.DEPLOY_MODE = "desktop"; env.CLOUD_MODE = false;
    h.callback = "http://127.0.0.1:32567";
    vi.stubEnv("OPENSHIP_CONNECTION_OBLIEN_CLIENT_ID", "");
    vi.stubEnv("OPENSHIP_CONNECTION_OBLIEN_CLIENT_SECRET", "");
    vi.stubEnv("OPENSHIP_DESKTOP_OBLIEN_CLIENT_ID", "");
    const registrations: { url: URL; init: RequestInit }[] = [];
    h.exchange.mockImplementationOnce(async (url: URL, init: RequestInit) => {
      registrations.push({ url, init });
      return {client_id:"native-public"};
    });
    const start = await beginConnectionAuthorization(ctx,{provider:"oblien",name:"Desktop VM",setup:"new"});
    expect(registrations).toHaveLength(1);
    expect(registrations[0].url.href).toBe("https://api.oblien.com/v2/oauth/register");
    const request = JSON.parse(String(registrations[0].init.body));
    expect(request.token_endpoint_auth_method).toBe("none");
    const url = new URL(start.url);
    expect(url.searchParams.get("client_id")).toBe("native-public");
    expect(url.searchParams.get("setup")).toBe("new");
    expect(request.scope).toBe("vm.read vm.runtime");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(request.redirect_uris).toEqual([url.searchParams.get("redirect_uri")]);
    await beginConnectionAuthorization(ctx,{provider:"oblien",name:"Another VM"});
    expect(registrations).toHaveLength(1);
    h.callback = "https://untrusted.example";
    await expect(beginConnectionAuthorization(ctx,{provider:"oblien",name:"Invalid"})).rejects.toMatchObject({code:"CONNECTION_CALLBACK_INVALID"});
    env.CLOUD_MODE = true;
    await expect(beginConnectionAuthorization(ctx,{provider:"oblien",name:"Cloud"})).rejects.toMatchObject({code:"CONNECTION_OAUTH_UNAVAILABLE"});
  } finally {
    env.DEPLOY_MODE = previous.mode; env.CLOUD_MODE = previous.cloud; h.callback = previous.callback;
  }
});
