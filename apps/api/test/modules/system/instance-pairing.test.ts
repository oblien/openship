import "../jobs/_env";
import { clientIpMiddleware } from "../../../src/middleware/client-ip";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { repos } from "@repo/db";
import { mintPatToken } from "@repo/platform/engine/lib/pat";
import { mintSession } from "../../../src/lib/cloud-auth-proxy";
import { handleApiError } from "../../../src/middleware/error-handler";
import * as controller from "../../../src/modules/system/instance/controller-state";
import { instanceRoutes } from "../../../src/modules/system/instance/instance.routes";
import { seedOwner } from "../jobs/_harness";

const app = new Hono()
  .onError(handleApiError)
  .use("*", clientIpMiddleware)
  .route("/api/system/instance", instanceRoutes);
function pair(token: string) {
  return app.request("/api/system/instance/pair", {
    method: "POST",
    body: "{}",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("rejects delegated credentials before consulting the active or connected controller", async () => {
  const owner = await seedOwner();
  const pat = mintPatToken();
  await repos.personalAccessToken.createWithGrants(
    {
      userId: owner.userId,
      organizationId: owner.orgId,
      name: "Scoped",
      tokenPrefix: pat.tokenPrefix,
      tokenHash: pat.tokenHash,
      scoped: true,
      readOnly: false,
      expiresAt: null,
    },
    [],
  );
  const state = vi
    .spyOn(controller, "controllerState")
    .mockRejectedValue(new Error("unexpected pairing"));
  for (const token of [pat.token, owner.token]) {
    const response = await pair(token);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "USER_SESSION_REQUIRED" });
  }
  expect(state).not.toHaveBeenCalled();
});

it("keeps pairing available to a signed-in teammate", async () => {
  const owner = await seedOwner();
  const session = await mintSession({
    purpose: "local-cli",
    userId: owner.userId,
    activeOrganizationId: owner.orgId,
  });
  const response = await pair(session.token);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ code: expect.any(String) });
});
