import { beforeEach, describe, expect, it } from "vitest";
import { managedRoutingFixture } from "../../test/managed-routing-fixture";
let h: ReturnType<typeof managedRoutingFixture>;
beforeEach(() => { h = managedRoutingFixture(); });

describe("shared static releases on managed ingress", () => {
  it.each([".", "dist"])("normalizes %s under its owned release and exports only the project route tree", async output => {
    await h.infra.registerRoute({ domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-a/${output}`, tls: true });
    expect(h.pages.create).toHaveBeenCalledWith(expect.objectContaining({ vm_id: h.workspaceId, path: `${h.paths.routes}/site` }));
    expect(h.scope.resolveUrl).not.toHaveBeenCalled();
    expect(h.routes.set).toHaveBeenCalledOnce();
  });
  it.each(["/etc", "/another-project/releases/site"])("refuses a static source outside the project: %s", async staticRoot => {
    await expect(h.infra.registerRoute({ domain: "site.opsh.io", staticRoot, tls: true })).rejects.toThrow("outside");
    expect(h.pages.create).not.toHaveBeenCalled();
    expect(h.executor.exec).not.toHaveBeenCalled();
  });
  it("rejects a symlink escaping the release tree before export", async () => {
    h.executor.exec.mockResolvedValueOnce("/etc");
    await expect(h.infra.registerRoute({ domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-a`, tls: true })).rejects.toThrow("outside");
    expect(h.pages.create).not.toHaveBeenCalled();
  });
  it("does not replace a Page when its ownership cannot be read", async () => {
    h.pages.get.mockRejectedValue(new Error("provider unavailable"));
    await expect(h.infra.registerRoute({ domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-a`, tls: true })).rejects.toThrow("provider unavailable");
    expect(h.pages.create).not.toHaveBeenCalled();
    expect(h.executor.exec).not.toHaveBeenCalled();
  });
  it("refuses to create a Page when the provider returns an incomplete lookup", async () => {
    h.pages.get.mockResolvedValueOnce({ success: false });
    await expect(h.infra.registerRoute({
      domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-a`, tls: true,
    })).rejects.toThrow();
    expect(h.pages.create).not.toHaveBeenCalled();
    expect(h.executor.exec).not.toHaveBeenCalled();
  });

  it("checks Page ownership again after staging and before replacing a release", async () => {
    const route = { domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-a`, tls: true };
    await h.infra.registerRoute(route);
    const original = h.executor.exec.getMockImplementation()!;
    h.executor.exec.mockImplementation(async command => {
      if (command.includes("cp -a")) {
        h.records.set("site", { ...h.records.get("site"), source_vm_id: "another-vm" });
      }
      return original(command);
    });
    await expect(h.infra.registerRoute(route)).rejects.toThrow("not owned");
    expect(h.pages.deploy).not.toHaveBeenCalled();
    expect(h.routes.set).toHaveBeenCalledOnce();
  });

  it("requires a successful deploy reply for a reused route directory", async () => {
    const route = { domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/dist`, tls: true };
    await h.infra.registerRoute(route);
    h.pages.deploy.mockRejectedValueOnce(new Error("lost deploy reply"));
    await expect(h.infra.registerRoute(route)).rejects.toThrow("lost deploy reply");
    expect(h.routes.set).toHaveBeenCalledOnce();
  });

  it("republishes the previous export when edge activation fails", async () => {
    await h.infra.registerRoute({ domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-a`, tls: true });
    const original = h.executor.exec.getMockImplementation()!;
    h.executor.exec.mockImplementation(async command => command.includes("printf restored") ? "restored" : original(command));
    h.routes.set.mockRejectedValueOnce(new Error("route table unavailable"));
    await expect(h.infra.registerRoute({ domain: "site.opsh.io", staticRoot: `${h.scope.staticReleaseRoot}/release-b`, tls: true })).rejects.toThrow("route table unavailable");
    expect(h.pages.deploy).toHaveBeenCalledTimes(2);
    expect(h.pages.deploy).toHaveBeenLastCalledWith("site", { vm_id: h.workspaceId, path: `${h.paths.routes}/site` });
  });
});

it("switches a live proxy hostname to exported files and back without claiming another hostname", async () => {
  const domain = "site.opsh.io";
  await h.infra.registerRoute({ domain, targetUrl: "http://127.0.0.1:3000", tls: true });
  const page = h.records.get("site");
  await h.infra.registerRoute({
    domain,
    staticRoot: `${h.scope.staticReleaseRoot}/release-a`,
    tls: true,
  });
  expect(h.records.get("site")).toBe(page);
  expect(h.pages.deploy).toHaveBeenCalledWith("site", {
    vm_id: h.workspaceId,
    path: `${h.paths.routes}/site`,
  });
  expect(JSON.stringify(h.routes.set.mock.lastCall)).toContain('"static"');
  expect(JSON.stringify(h.routes.set.mock.lastCall)).not.toContain('"proxy"');
  await h.infra.registerRoute({ domain, targetUrl: "http://127.0.0.1:3000", tls: true });
  expect(JSON.stringify(h.routes.set.mock.lastCall)).toContain('"proxy"');
  expect(h.pages.create).toHaveBeenCalledTimes(1);
});
