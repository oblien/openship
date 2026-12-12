// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPublicEndpoint } from "@/context/deployment/types";
import BuildSettings from "./BuildSettings";

const mocks = vi.hoisted(() => ({ config: {} as any, updateConfig: vi.fn() }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ baseDomain: "opsh.test" }) }));
vi.mock("@/context/DeploymentContext", () => ({
  useOptionalDeployment: () => ({
    config: mocks.config,
    updateConfig: mocks.updateConfig,
    updateOptions: vi.fn(),
  }),
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.updateConfig.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "only exposes app target fields for serving domains (server=%s)",
  async (hasServer) => {
    const redirect = createPublicEndpoint({
      domainType: "custom",
      customDomain: "example.com",
      redirectTo: "www.example.com",
      redirectStatus: 301,
      port: "3000",
      targetPath: "/",
    });
    const serving = createPublicEndpoint({
      domainType: "custom",
      customDomain: "www.example.com",
      port: "3000",
      targetPath: "/",
    });
    mocks.config = {
      framework: "vite",
      publicEndpoints: [redirect, serving],
      options: { hasBuild: true, hasServer, productionPort: "3000" },
    };
    await act(async () => root.render(<BuildSettings />));
    const labels = Array.from(container.querySelectorAll("label")).filter((label) =>
      /(?:Path|Port) for/.test(label.textContent ?? ""),
    );
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toContain("www.example.com");
    if (hasServer) {
      const input = document.getElementById(labels[0].htmlFor) as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "8080",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(mocks.updateConfig).toHaveBeenCalledWith(
        expect.objectContaining({ publicEndpoints: [redirect, { ...serving, port: "8080" }] }),
      );
    }
    mocks.config.publicEndpoints = [
      { ...redirect, redirectTo: undefined, redirectStatus: undefined },
      serving,
    ];
    await act(async () => root.render(<BuildSettings key="both" />));
    expect(
      Array.from(container.querySelectorAll("label")).filter((label) =>
        /(?:Path|Port) for/.test(label.textContent ?? ""),
      ),
    ).toHaveLength(2);
  },
);

it("reuses controlled fields in saved settings without exposing or changing route targets", async () => {
  const updateOptions = vi.fn();
  const updateConfig = vi.fn();
  const config = {
    framework: "nextjs", runtimeMode: "bare",
    publicEndpoints: [
      createPublicEndpoint({ domainType: "custom", customDomain: "app.example.com", port: "3000" }),
      createPublicEndpoint({ domainType: "custom", customDomain: "metrics.example.com", port: "9000" }),
    ],
    options: { hasBuild: true, hasServer: true, workloadType: "web", productionPort: "3000" },
  };
  mocks.config = { framework: "static", options: { hasServer: false } };
  await act(async () => root.render(<BuildSettings surface="settings" buildConfig={config}
    updateOptions={updateOptions} updateConfig={updateConfig} />));
  expect(container.textContent).not.toContain("metrics.example.com");
  const port = container.querySelector<HTMLInputElement>('input[type="number"]')!;
  expect(port.value).toBe("3000");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(port, "8080");
    port.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(updateOptions).toHaveBeenCalledExactlyOnceWith({ productionPort: "8080" });
  expect(updateConfig).not.toHaveBeenCalled();
  expect(mocks.updateConfig).not.toHaveBeenCalled();
});

it.each(["static", "node", "nextjs"] as const)("shows only usable Workers build settings for %s", async (framework) => {
  const hasServer = framework !== "static";
  const config = {
    framework,
    deployTarget: "cloudflare",
    cloudflareRelease: { kind: hasServer ? "node" : "static" },
    publicEndpoints: [createPublicEndpoint({ domainType: "custom", customDomain: "unused.example.org" })],
    options: { hasBuild: true, hasServer, productionPort: "3000" },
  };
  await act(async () => root.render(<BuildSettings surface="settings" buildConfig={config} />));
  const labels = [...container.querySelectorAll("label")].map(label => label.textContent).join(" ");
  expect(container.textContent).not.toMatch(/unused\.example\.org|Runtime image|Build image/);
  expect(container.querySelectorAll('[role="group"] button[aria-pressed]')).toHaveLength(1);
  expect(labels).toMatch(/Build Command/i);
  expect(/Output Directory/i.test(labels)).toBe(!hasServer);
  expect(/Start Command/i.test(labels)).toBe(framework === "node");
});
