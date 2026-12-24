// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPublicEndpoint } from "@/context/deployment/types";
import PublicEndpointsCard from "./PublicEndpointsCard";
import { RoutingDraftContext } from "@/components/domains/RoutingCustomDomain";

const h = vi.hoisted(() => ({ selfHosted: true, deployTarget: null as string | null, routingDnsConnections: {} as Record<string,string>, updateConfig: vi.fn() }));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: {
    providers: async () => ({ data: [{ id: "cloudflare", label: "Cloudflare" }] }),
    list: async () => ({ data: [{ id: "cloudflare-team", status: "active", provider: "cloudflare" }] }),
  },
}));
vi.mock("@/lib/api/dns", () => ({ dnsApi: { inspectRoute: async () => ({ records: [] }), listCredentialZones: async () => ({ data: [{id: "zone", name: "example.com"}] }) } }));
vi.mock("@/lib/auth-client", () => ({ authClient: { organization: { getActiveMemberRole: async () => ({ data: { role: "admin" } }) } } }));
vi.mock("@/context/PlatformContext", () => ({
  usePlatform: () => ({ selfHosted: h.selfHosted, baseDomain: "opsh.test" }),
}));
vi.mock("@/context/DeploymentContext", () => ({
  useOptionalDeployment: () =>
    h.deployTarget ? { config: { deployTarget: h.deployTarget, routingDnsConnections: h.routingDnsConnections }, updateConfig: h.updateConfig } : null,
}));
vi.mock("@/context/CloudContext", () => ({ useDefaultDomainType: () => "free" }));
vi.mock("@/context/ModalContext", () => ({
  useModal: () => ({ showModal: vi.fn(), hideModal: vi.fn() }),
}));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  h.selfHosted = true;
  h.deployTarget = null;
  h.routingDnsConnections = {};
  h.updateConfig.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

it.each([
  { selfHosted: false, target: "server", supported: false },
  { selfHosted: true, target: "server", supported: true },
  { selfHosted: true, target: "cloud", supported: false },
  { selfHosted: true, target: "cluster", supported: false },
])(
  "matches route protection availability for controller=$selfHosted, target=$target",
  async ({ selfHosted, target, supported }) => {
    h.selfHosted = selfHosted;
    h.deployTarget = target;
    await act(async () =>
      root.render(
        <PublicEndpointsCard
          projectName="private"
          endpoints={[
            createPublicEndpoint({
              domainType: "custom",
              customDomain: "private.example.com",
              port: "3000",
            }),
          ]}
          hasServer
          runtimePort="3000"
          hideHeader
          onChange={vi.fn()}
        />,
      ),
    );
    const protection = container.querySelector<HTMLButtonElement>(
      'button[aria-label$=": private.example.com"]',
    );
    expect(protection).not.toBeNull();
    await act(async () => protection!.click());
    expect(document.querySelector('input[type="password"]') !== null).toBe(supported);
  },
);

it.each([
  { hostnames: ["private.example.com"], supported: false },
  { hostnames: ["other.example.com"], supported: true },
])(
  "hides the password form for hostnames behind external ingress (supported=$supported)",
  async ({ hostnames, supported }) => {
    h.selfHosted = true;
    h.deployTarget = "server";
    await act(async () =>
      root.render(
        <PublicEndpointsCard
          projectName="private"
          endpoints={[
            createPublicEndpoint({
              domainType: "custom",
              customDomain: "private.example.com",
              port: "3000",
            }),
          ]}
          hasServer
          runtimePort="3000"
          hideHeader
          externalIngressHostnames={new Set(hostnames)}
          onChange={vi.fn()}
        />,
      ),
    );
    const protection = container.querySelector<HTMLButtonElement>(
      'button[aria-label$=": private.example.com"]',
    );
    expect(protection).not.toBeNull();
    await act(async () => protection!.click());
    expect(document.querySelector('input[type="password"]') !== null).toBe(supported);
  },
);
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each([true, false])(
  "preserves imported proxy paths only when requested (%s)",
  async (preserveProxyPaths) => {
    const endpoint = createPublicEndpoint({
      domainType: "custom",
      customDomain: "api.example.com",
      port: "3000",
      targetPath: "/v1",
      exact: true,
    });
    const onChange = vi.fn();
    await act(async () =>
      root.render(
        <PublicEndpointsCard
          projectName="api"
          endpoints={[endpoint]}
          hasServer
          runtimePort="3000"
          hideHeader
          hideTypeToggle
          portInline
          preserveProxyPaths={preserveProxyPaths}
          onChange={onChange}
        />,
      ),
    );
    const port =
      container.querySelector<HTMLInputElement>('input[aria-label="Port"]') ??
      Array.from(container.querySelectorAll("input")).find((input) => input.value === "3000");
    expect(port).toBeDefined();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(port, "8080");
      port!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          customDomain: "api.example.com",
          port: "8080",
          targetPath: preserveProxyPaths ? "/v1" : "",
          exact: true,
        }),
      ],
      "8080",
    );
  },
);

it("adds domains with the caller's selected type when its internal type switch is hidden", async () => {
  const onChange = vi.fn();
  await act(async () =>
    root.render(
      <PublicEndpointsCard
        projectName="api"
        endpoints={[
          createPublicEndpoint({
            domainType: "custom",
            customDomain: "api.example.com",
            port: "3000",
          }),
        ]}
        hasServer
        runtimePort="3000"
        hideHeader
        hideTypeToggle
        onChange={onChange}
      />,
    ),
  );
  const add =
    container.querySelector<HTMLButtonElement>('[aria-label="Add domain"]') ??
    Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Add domain",
    );
  expect(add).toBeDefined();
  await act(async () => add!.click());
  expect(onChange).toHaveBeenCalledWith(
    [
      expect.objectContaining({ domainType: "custom", customDomain: "api.example.com" }),
      expect.objectContaining({ domainType: "custom", port: "3000" }),
    ],
    "3000",
  );
});

it("clears incoming redirects when the serving hostname is removed", async () => {
  const serving = createPublicEndpoint({
    domainType: "custom",
    customDomain: "example.com",
    port: "3000",
  });
  const redirect = createPublicEndpoint({
    domainType: "custom",
    customDomain: "www.example.com",
    port: "3000",
    redirectTo: "example.com",
    redirectStatus: 301,
  });
  const onChange = vi.fn();
  await act(async () =>
    root.render(
      <PublicEndpointsCard
        projectName="site"
        endpoints={[serving, redirect]}
        hasServer
        runtimePort="3000"
        allowRedirects
        onChange={onChange}
      />,
    ),
  );
  const remove = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Remove",
  )!;
  await act(async () => remove.click());
  expect(onChange).toHaveBeenLastCalledWith(
    [
      expect.objectContaining({
        customDomain: "www.example.com",
        redirectTo: "",
        redirectStatus: undefined,
      }),
    ],
    "3000",
  );
});

it("carries the chosen connection to the www route when the user enables the pair", async () => {
  h.deployTarget = "server";
  h.routingDnsConnections = { "example.com": "cloudflare-team" };
  const onChange = vi.fn();
  await act(async () => root.render(
    <PublicEndpointsCard projectName="site" endpoints={[createPublicEndpoint({
      domainType: "custom", customDomain: "example.com", port: "3000",
    })]} hasServer runtimePort="3000" allowWww onChange={onChange} />,
  ));
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label*="www"]');
  expect(toggle).not.toBeNull();
  await act(async () => toggle!.click());
  expect(h.updateConfig).toHaveBeenCalledWith({ routingDnsConnections: {
    "example.com": "cloudflare-team", "www.example.com": "cloudflare-team",
  } });
  expect(onChange.mock.calls[0][0]).toHaveLength(2);
});

it("keeps the first server route when adding and editing a second hostname and upstream port", async () => {
  h.deployTarget = "server";
  const first = createPublicEndpoint({ domainType: "custom", customDomain: "web.example.net", port: "3000" });
  const saved = vi.fn();
  const pending = vi.fn();
  function App() {
    const [endpoints, setEndpoints] = useState([first]);
    return <RoutingDraftContext.Provider value={pending}>
      <PublicEndpointsCard projectName="site" endpoints={endpoints} hasServer runtimePort="3000" hideTypeToggle portInline
        onChange={(routes, port) => { setEndpoints(routes); saved(routes, port); }} />
    </RoutingDraftContext.Provider>;
  }
  await act(async () => root.render(<App />));
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Add domain"]')!.click());
  const row = container.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
  const panel = document.getElementById(row.getAttribute("aria-controls")!)!;
  expect(pending).not.toHaveBeenCalled();
  await act(async () => panel.querySelector<HTMLInputElement>('input[value="cloudflare"]')!.click());
  const editorId = pending.mock.calls[0][0];
  expect(pending).toHaveBeenLastCalledWith(editorId, true);
  await act(async () => panel.querySelector<HTMLInputElement>('input[value="manual"]')!.click());
  expect(pending).toHaveBeenLastCalledWith(editorId, false);
  async function type(input: HTMLInputElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await type(panel.querySelector<HTMLInputElement>('input[placeholder="app.example.com"]')!, "api.example.net");
  await type([...panel.querySelectorAll("input")].find(input => input.value === "3000")!, "8080");
  expect(saved).toHaveBeenLastCalledWith([first, expect.objectContaining({ customDomain: "api.example.net", port: "8080" })], "3000");
  await act(async () => container.querySelectorAll<HTMLButtonElement>('[aria-label="Remove"]')[1].click());
  expect(saved).toHaveBeenLastCalledWith([first], "3000");
});
