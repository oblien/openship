import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@repo/core";
import { CLOUD_DOCKER_BRIDGE_PORT } from "../runtime/cloud/docker-bridge-source";
import { managedRoutingFixture } from "../../test/managed-routing-fixture";
let h: ReturnType<typeof managedRoutingFixture>;
beforeEach(() => { h = managedRoutingFixture(); });
const route = { domain: "app.opsh.io", targetUrl: "http://127.0.0.1:3000", tls: true };

describe("project routes on a managed server", () => {
  it("writes a readable public placeholder only when creating the route Page", async () => {
    await h.infra.registerRoute(route);
    expect(h.executor.writeFile).toHaveBeenCalledWith(
      `${h.records.get("app")!.exported_path}/index.html`,
      expect.stringContaining("Application starting"),
      { mode: 0o644 },
    );
    await h.infra.registerRoute(route);
    expect(h.executor.writeFile).toHaveBeenCalledOnce();
  });

  it.each([301, 302, 307, 308])("publishes a terminal canonical redirect and can return to serving the app (%s)", async statusCode => {
    const redirect = { ...route, redirectHost: { target: "primary.example.com", statusCode } };
    await h.infra.registerRoute(redirect);
    await h.infra.registerRoute(redirect);
    expect(h.workspace.network.getFirewall).not.toHaveBeenCalled();
    expect(h.routes.set).toHaveBeenLastCalledWith(route.domain, {
      routes: [{ match: { path: "/(.*)", type: "wildcard" }, action: { kind: "redirect", status: statusCode, to: "https://primary.example.com/$1" } }],
    });
    expect(h.pages.create).toHaveBeenCalledOnce();
    await h.infra.registerRoute(route);
    expect(h.routes.set).toHaveBeenLastCalledWith(route.domain, { routes: [{ match: { path: "/", type: "prefix" }, action: { kind: "proxy", vm: h.workspaceId, port: 3000 } }] });
    expect(h.pages.create).toHaveBeenCalledOnce();
  });

  it("publishes only explicit paths without adding a root proxy or static fallback", async () => {
    await h.infra.registerRoute({
      domain: route.domain, tls: true, notFound: true,
      proxyLocations: [{ pathPrefix: "/v3", targetUrl: route.targetUrl }],
    });
    expect(h.routes.set).toHaveBeenCalledWith(route.domain, {
      spa: false,
      routes: [{ match: { path: "/v3", type: "prefix" }, action: { kind: "proxy", vm: h.workspaceId, port: 3000 } }],
    });
  });
  it("updates one project-owned Page repeatedly without a new workspace", async () => {
    await h.infra.registerRoute(route);
    await h.infra.registerRoute(route);
    expect(h.pages.create).toHaveBeenCalledOnce();
    expect(h.routes.set).toHaveBeenCalledTimes(2);
    expect(h.routes.set).toHaveBeenLastCalledWith(route.domain, { routes: [{ match: { path: "/", type: "prefix" }, action: { kind: "proxy", vm: h.workspaceId, port: 3000 } }] });
    expect(h.workspace.network.addFirewallRule).toHaveBeenCalledOnce();
  });
  it.each(["namespace", "source_vm_id", "exported_path"])("refuses a changed %s before mutating the route", async field => {
    await h.infra.registerRoute(route);
    h.records.get("app")![field] = "another-owner";
    h.routes.set.mockClear(); h.pages.enable.mockClear();
    await expect(h.infra.registerRoute(route)).rejects.toThrow("not owned");
    expect(h.routes.set).not.toHaveBeenCalled();
    expect(h.pages.enable).not.toHaveBeenCalled();
  });
  it.each(["http://127.0.0.1:4000", "http://attacker.example:3000", "http://user:secret@127.0.0.1:3000", "ftp://127.0.0.1:3000"])("rejects an unowned upstream %s", async targetUrl => {
    await expect(h.infra.registerRoute({ ...route, targetUrl })).rejects.toThrow();
    expect(h.pages.create).not.toHaveBeenCalled();
    expect(h.routes.set).not.toHaveBeenCalled();
  });
  it("does not treat a Cloud policy refusal as a competing Page create", async () => {
    const denied = new AppError("Deployment blocked", 409, "CLOUD_DEPLOYMENT_BLOCKED");
    h.pages.create.mockRejectedValueOnce(denied);
    await expect(h.infra.registerRoute(route)).rejects.toBe(denied);
    expect(h.pages.get).toHaveBeenCalledOnce();
    expect(h.pages.enable).not.toHaveBeenCalled();
    expect(h.routes.set).not.toHaveBeenCalled();
  });
  it("preserves provider failure and remains retryable", async () => {
    h.routes.set.mockRejectedValueOnce(new Error("edge unavailable"));
    await expect(h.infra.registerRoute(route)).rejects.toThrow("edge unavailable");
    await h.infra.registerRoute(route);
    expect(h.pages.create).toHaveBeenCalledOnce();
  });
  it("validates every composite backend, not only the root", async () => {
    await h.infra.registerRoute(route);
    h.routes.set.mockClear();
    h.workspace.network.getFirewall.mockClear();
    await expect(h.infra.setDomainRoutes(route.domain, { routes: [{ match: { path: "/admin", type: "prefix" }, action: { kind: "proxy", vm: "another-vm", port: 3000 } }] })).rejects.toThrow("does not belong");
    await expect(h.infra.setDomainRoutes(route.domain, { routes: [{ match: { path: "/admin", type: "prefix" }, action: { kind: "proxy", vm: h.workspaceId, port: 4000 } }] })).rejects.toThrow("unowned");
    expect(h.routes.set).not.toHaveBeenCalled();
    expect(h.workspace.network.getFirewall).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "blocks publication with host ingress off even if Edge lists the port (split=%s)",
    async (separated) => {
      const network = h.workspace.network;
      network.getFirewall.mockResolvedValue({
        revision: 5,
        private_ports: [3000],
        edge_separated: separated,
        edge_port_ranges: [{ start: 3000, end: 3000 }],
      });
      network.get.mockResolvedValue({ public_access: false });

      await expect(h.infra.registerRoute(route)).rejects.toThrow("Edge access");
      expect(network.addFirewallRule).not.toHaveBeenCalled();
      expect(h.executor.writeFile).not.toHaveBeenCalled();
      expect(h.pages.create).not.toHaveBeenCalled();
      expect(h.routes.set).not.toHaveBeenCalled();
    },
  );

  it("keeps a blocked VM closed during redeploy and route edits", async () => {
    await h.infra.registerRoute(route);
    h.routes.set.mockClear();
    const network = h.workspace.network;
    network.addFirewallRule.mockClear();
    network.get.mockResolvedValue({ public_access: false });

    await expect(h.infra.registerRoute(route)).rejects.toThrow("Edge access");
    await expect(
      h.infra.setDomainRoutes(route.domain, {
        routes: [
          {
            match: { path: "/", type: "prefix" },
            action: { kind: "proxy", vm: h.workspaceId, port: 3000 },
          },
        ],
      }),
    ).rejects.toThrow("Edge access");
    expect(network.addFirewallRule).not.toHaveBeenCalled();
    expect(h.routes.set).not.toHaveBeenCalled();
  });

  it("respects an existing Edge range even with no private rule", async () => {
    h.workspace.network.getFirewall.mockResolvedValue({
      private_ports: [],
      edge_port_ranges: [{ start: 2999, end: 3010 }],
      revision: 5,
    });
    await h.infra.registerRoute(route);
    expect(h.workspace.network.addFirewallRule).not.toHaveBeenCalled();
    expect(h.routes.set).toHaveBeenCalledOnce();
  });

  it("uses each confirmed revision for distinct ports on a route edit", async () => {
    await h.infra.registerRoute({
      ...route,
      redirectHost: { target: "primary.example.com", statusCode: 301 },
    });
    vi.mocked(h.scope.resolveUrl).mockResolvedValueOnce(3000).mockResolvedValueOnce(3001);
    await h.infra.setDomainRoutes(route.domain, {
      routes: [3000, 3001, 3000].map((port, i) => ({
        match: { path: `/v${i}`, type: "prefix" },
        action: { kind: "proxy", vm: h.workspaceId, port },
      })),
    });
    expect(h.workspace.network.addFirewallRule.mock.calls).toEqual([
      [{ expected_revision: 1, port: 3000, exposure: ["edge"] }],
      [{ expected_revision: 2, port: 3001, exposure: ["edge"] }],
    ]);
  });

  it("rejects a Docker bridge target before granting any of the route's ports", async () => {
    vi.mocked(h.scope.resolveUrl).mockImplementation(async (url) => Number(new URL(url).port));
    await expect(
      h.infra.registerRoute({
        ...route,
        proxyLocations: [
          { pathPrefix: "/api", targetUrl: `http://127.0.0.1:${CLOUD_DOCKER_BRIDGE_PORT}` },
        ],
      }),
    ).rejects.toMatchObject({ code: "CLOUD_ROUTE_TARGET_INVALID" });
    expect(h.workspace.network.addFirewallRule).not.toHaveBeenCalled();
    expect(h.routes.set).not.toHaveBeenCalled();
  });

  it("preserves combined firewalls and refuses to switch on the shared source gate", async () => {
    const network = h.workspace.network;
    network.getFirewall.mockResolvedValue({ revision: 3, private_ports: [443] });
    network.get.mockResolvedValueOnce({ public_access: false });
    await expect(h.infra.registerRoute(route)).rejects.toThrow("Edge access");
    expect(network.addFirewallRule).not.toHaveBeenCalled();
    expect(h.routes.set).not.toHaveBeenCalled();

    network.addFirewallRule.mockResolvedValueOnce({ revision: 4, private_ports: [443, 3000] });
    await h.infra.registerRoute(route);
    expect(network.addFirewallRule).toHaveBeenCalledWith({
      expected_revision: 3,
      port: 3000,
      exposure: ["private", "edge"],
    });
  });

  it("does not publish after a conflict or a private-only acknowledgement", async () => {
    const conflict = new Error("stale revision");
    h.workspace.network.addFirewallRule.mockRejectedValueOnce(conflict).mockResolvedValueOnce({
      revision: 2,
      private_ports: [3000],
      edge_port_ranges: [],
    });
    await expect(h.infra.registerRoute(route)).rejects.toBe(conflict);
    await expect(h.infra.registerRoute(route)).rejects.toThrow("confirm Edge access");
    expect(h.pages.enable).not.toHaveBeenCalled();
    expect(h.routes.set).not.toHaveBeenCalled();
    await h.infra.registerRoute(route);
    expect(h.routes.set).toHaveBeenCalledOnce();
  });
});


it.each([true, false])("publishes the static SPA policy through the existing owned Page: %s", async (spaFallback) => {
  await h.infra.registerRoute({ domain: route.domain, tls: true,
    staticRoot: `${h.scope.staticReleaseRoot}/release-one`, spaFallback });
  expect(h.executor.writeFile).not.toHaveBeenCalled();
  expect(h.workspace.network.getFirewall).not.toHaveBeenCalled();
  expect(h.routes.set).toHaveBeenLastCalledWith(route.domain, { routes: [], static: { page: "app" }, spa: spaFallback });
});
