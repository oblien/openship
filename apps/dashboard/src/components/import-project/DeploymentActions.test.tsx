// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { DEFAULT_CONFIG, INITIAL_STATE, createPublicEndpoint, normalizeComposeService, type DeploymentContextType } from "@/context/deployment/types";
import { decodeSlug, encodeProjectSlug } from "@/utils/repoSlug";
import { DeploymentActions, DeploymentConfigurationAction } from "./DeploymentActions";
import { DeploymentHeader } from "./DeploymentHeader";
import DeploymentDetails from "./DeploymentDetails";
import { getDeploymentSites } from "./deployment-sites";

const mocks = vi.hoisted(() => ({ push: vi.fn(), invalidate: vi.fn(), stop: vi.fn(), baseDomain: "apps.example.test", scopeReady: true }));
let deployment: Pick<DeploymentContextType, "config" | "state" | "deploymentStatus" | "stopDeployment">;
vi.mock("@/context/DeploymentContext", () => ({ useDeployment: () => deployment }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ baseDomain: mocks.baseDomain }) }));
vi.mock("@/hooks/use-scoped-resource", () => ({ useResourceScope: () => "user:org:cloud", useResourceScopeReady: () => mocks.scopeReady }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/hooks/useProjectEndpoints", () => ({ invalidateProjectCaches: mocks.invalidate }));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? key),
}));

const copy = baseDictionary.importProject.deploymentProcessing;
const endpoint = (hostname: string) => createPublicEndpoint({ domainType: "custom", customDomain: hostname, port: "3000" });
let root: Root;
let host: HTMLDivElement;
const redeploy = vi.fn<() => Promise<string | null>>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.baseDomain = "apps.example.test";
  mocks.scopeReady = true;
  redeploy.mockResolvedValue(null);
  deployment = {
    config: { ...structuredClone(DEFAULT_CONFIG), projectId: "project", projectName: "Example", publicEndpoints: [] },
    state: { ...structuredClone(INITIAL_STATE), projectId: "project", deploymentId: "deployment", deploymentSuccess: true },
    deploymentStatus: "ready",
    stopDeployment: mocks.stop,
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render(header = false) {
  await act(async () => root.render(header ? <DeploymentHeader onRedeploy={redeploy} /> : <DeploymentActions onRedeploy={redeploy} />));
}
function button(label: string) {
  return [...host.querySelectorAll("button")].find(element => element.getAttribute("aria-label") === label || element.textContent === label)!;
}
async function openSites() {
  await act(async () => button(copy.openSite).click());
  return host.querySelector<HTMLUListElement>("nav ul")!;
}
function compose() {
  deployment.config.projectType = "services";
  deployment.config.serviceDeploymentMode = "services";
  deployment.config.services = [
    normalizeComposeService({ id: "svc-api", name: "api", exposed: true, publicEndpoints: [endpoint("api.example.com"), endpoint("api-alias.example.com")] }),
    normalizeComposeService({ id: "svc-web", name: "web", exposed: true, publicEndpoints: [endpoint("www.example.com")] }),
  ];
}

describe("deployment destinations", () => {
  it("offers Stop during an AWS build and Open project once AWS publication starts", async () => {
    deployment.config.deployTarget = "aws";
    deployment.deploymentStatus = "building";
    await render();
    expect(button(copy.stopDeployment)).toBeDefined();
    deployment.deploymentStatus = "deploying";
    await render();
    expect(button(copy.stopDeployment)).toBeUndefined();
    expect(button(copy.redeploy)).toBeUndefined();
    expect(button(copy.openProject)).toBeDefined();
  });
  it.each(["fixture", "release"])("reopens configuration by project for a %s source", async (provider) => {
    Object.assign(deployment.config, { gitProvider: provider, owner: "group/team", repo: "app" });
    await act(async () => root.render(<DeploymentConfigurationAction />));
    const url = new URL(host.querySelector("a")!.href, "http://localhost");
    expect(decodeSlug(url.pathname.slice("/deploy/".length))).toEqual({ kind: "project", projectId: "project" });
  });
  it("shows Live · Verifying with published links and Stop, without allowing a competing redeploy", async () => {
    deployment.deploymentStatus = "verifying";
    deployment.state.deploymentSuccess = false;
    deployment.state.verification = { startedAt: new Date().toISOString(), urls: ["http://example.test:8080/path"] };
    await render(true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(copy.status.liveVerifying);
    expect(host.querySelector(`a[href="http://example.test:8080/path"]`)).not.toBeNull();
    expect(button(copy.openProject)).toBeDefined();
    expect(button(copy.redeploy)).toBeUndefined();
    await act(async () => button(copy.stopDeployment).click());
    expect(mocks.stop).toHaveBeenCalledOnce();
  });

  it("does not call a private or unpublished deployment Live or invent links from its configuration", async () => {
    deployment.deploymentStatus = "verifying";
    deployment.state.deploymentSuccess = false;
    deployment.state.verification = { startedAt: new Date().toISOString(), urls: [] };
    deployment.config.publicEndpoints = [endpoint("not-published.test")];
    await render(true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(copy.status.verifying);
    expect(host.querySelector('[role="status"]')?.textContent).not.toContain(copy.status.liveVerifying);
    expect([...host.querySelectorAll('a')].some(a => a.textContent === copy.openSite)).toBe(false);
  });

  it.each(["failed", "cancelled"] as const)("hides previously published links after %s verification", async status => {
    deployment.deploymentStatus = status;
    deployment.state.verification = { startedAt: new Date().toISOString(), urls: ["https://example.test"] };
    await render(true);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(copy.status[status]);
    expect(host.querySelector('a[href="https://example.test/"]')).toBeNull();
  });

  it("waits for the account and Cloud identity before making a navigable investigation link", async () => {
    deployment.deploymentStatus = "failed";
    mocks.scopeReady = false;
    await render(true);
    expect(button("Investigate with AI").disabled).toBe(true);
    expect(host.querySelector('a[aria-label="Investigate with AI"]')).toBeNull();
    mocks.scopeReady = true;
    await render(true);
    expect(host.querySelector('a[aria-label="Investigate with AI"]')).not.toBeNull();
  });

  it.each([false, true])("offers the exact failed deployment to investigate from the shared header (Compose: %s)", async isCompose => {
    if (isCompose) compose();
    deployment.deploymentStatus = "failed";
    await render(true);
    const link = host.querySelector<HTMLAnchorElement>('a[aria-label="Investigate with AI"]')!;
    const search = new URL(link.href).searchParams;
    expect(search.get("deployment")).toBe("deployment");
    expect(search.get("project")).toBe("project");
    expect(search.get("scope")).toMatch(/^[a-f0-9]{64}$/);
    expect(redeploy).not.toHaveBeenCalled();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it.each(["ready", "building", "deploying", "cancelled"] as const)("does not offer a failed-deploy investigation for %s", async status => {
    deployment.deploymentStatus = status;
    await render(true);
    expect(host.querySelector('a[aria-label="Investigate with AI"]')).toBeNull();
  });

  it("opens the sole public hostname directly", async () => {
    deployment.config.publicEndpoints = [endpoint("  WWW.Example.com  ")];
    await render();
    const link = [...host.querySelectorAll("a")].find(element => element.textContent === copy.openSite)!;
    expect(link.getAttribute("href")).toBe("https://www.example.com");
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
    expect(button(copy.openSite)).toBeUndefined();
  });

  it("offers every Compose service domain and follows the chosen link, including aliases", async () => {
    compose();
    await render();
    expect(host.querySelector('a[href="https://api.example.com"]')).toBeNull();
    const list = await openSites();
    const links = [...list.querySelectorAll("a")];
    expect(links.map(link => link.href)).toEqual(["https://api.example.com/", "https://api-alias.example.com/", "https://www.example.com/"]);
    expect(links[1].textContent).toContain("api");
    expect(links[2].textContent).toContain("web");
    const navigate = vi.fn();
    links[2].addEventListener("click", event => { event.preventDefault(); navigate((event.currentTarget as HTMLAnchorElement).href); });
    await act(async () => links[2].click());
    expect(navigate).toHaveBeenCalledWith("https://www.example.com/");
    expect(host.querySelector("nav ul")).toBeNull();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("offers a picker for a single application's multiple endpoints too", async () => {
    deployment.config.publicEndpoints = [endpoint("example.com"), endpoint("www.example.com")];
    await render();
    expect([...(await openSites()).querySelectorAll("a")].map(link => link.hostname)).toEqual(["example.com", "www.example.com"]);
  });

  it("deduplicates hostnames while retaining the services they belong to", () => {
    compose();
    deployment.config.services[0].publicEndpoints = [endpoint("EXAMPLE.com"), endpoint(" example.com ")];
    deployment.config.services[1].publicEndpoints = [endpoint("example.com")];
    expect(getDeploymentSites(deployment.config, deployment.state.serviceStatuses, mocks.baseDomain)).toEqual([{ hostname: "example.com", serviceNames: ["api", "web"] }]);
  });

  it("omits failed and private services, and supports older service domain fields", () => {
    compose();
    deployment.state.serviceStatuses = [{ serviceId: "svc-api", serviceName: "api", status: "failed" }];
    deployment.config.services.push(normalizeComposeService({ name: "private", exposed: false, publicEndpoints: [endpoint("private.example.com")] }));
    deployment.config.services.push(normalizeComposeService({ name: "legacy", exposed: true, domainType: "custom", customDomain: "legacy.example.com" }));
    expect(getDeploymentSites(deployment.config, deployment.state.serviceStatuses, mocks.baseDomain).map(site => site.hostname)).toEqual(["www.example.com", "legacy.example.com"]);
  });

  it("opens the published AWS URL and never falls back to a configured server hostname", async () => {
    deployment.config.deployTarget = "aws";
    deployment.config.publicEndpoints = [endpoint("old.example.com")];
    expect(getDeploymentSites(deployment.config, [], mocks.baseDomain)).toEqual([]);
    deployment.state.publishedUrl = "https://release.cloudfront.net/";
    await render();
    expect(host.querySelector('a[href="https://release.cloudfront.net/"]')).not.toBeNull();
    expect(host.textContent).not.toContain("old.example.com");
  });

  it("does not manufacture a free hostname without a base domain", async () => {
    mocks.baseDomain = "";
    deployment.config.publicEndpoints = [createPublicEndpoint({ domain: "example", domainType: "free" }), endpoint("custom.example.com")];
    await render();
    expect(host.querySelector('a[href="https://custom.example.com"]')).not.toBeNull();
    expect(getDeploymentSites(deployment.config, [], mocks.baseDomain)).toHaveLength(1);
  });

  it("resolves configured free domains without using the project display name", () => {
    deployment.config.projectName = "Not A Hostname";
    deployment.config.publicEndpoints = [createPublicEndpoint({ domain: "chosen", domainType: "free" })];
    expect(getDeploymentSites(deployment.config, [], mocks.baseDomain)[0].hostname).toBe("chosen.apps.example.test");
  });

  it.each(["private", "empty", "wildcard"])("does not offer an unusable Open site action for %s routing", async mode => {
    deployment.config.noPublicRoute = mode === "private";
    deployment.config.publicEndpoints = mode === "empty" ? [] : [endpoint(mode === "wildcard" ? "*.example.com" : "example.com")];
    await render();
    expect(host.textContent).not.toContain(copy.openSite);
    await act(async () => button(copy.openProject).click());
    expect(mocks.invalidate).toHaveBeenCalledWith("project");
    expect(mocks.push).toHaveBeenCalledWith("/projects/project");
  });

  it("dismisses the picker with Escape and restores keyboard focus", async () => {
    compose();
    await render();
    const list = await openSites();
    const link = list.querySelector("a")!;
    await act(async () => { link.focus(); link.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(button(copy.openSite).getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button(copy.openSite));
  });
});

describe("shared deployment controls", () => {
  it("keeps cancellation pending until the worker has acknowledged it", async () => {
    deployment.deploymentStatus = "cancelled";
    deployment.state.cancellationPending = true;
    await render();
    expect(button(copy.stopping).disabled).toBe(true);
    expect(button(copy.redeploy)).toBeUndefined();
    expect(host.textContent).not.toContain(copy.openSite);
  });

  it("shows Stopping in the header until cancellation finishes, then enables redeploy", async () => {
    deployment.deploymentStatus = "cancelled";
    deployment.state.cancellationPending = true;
    await render(true);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(copy.stopping);
    expect(button(copy.stopping).disabled).toBe(true);
    expect(button(copy.redeploy)).toBeUndefined();

    deployment.state.cancellationPending = false;
    await render(true);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(copy.status.cancelled);
    expect(button(copy.redeploy).disabled).toBe(false);
    await act(async () => button(copy.redeploy).click());
    expect(redeploy).toHaveBeenCalledOnce();
  });

  it("stops an active deployment and disables the action while stopping", async () => {
    deployment.deploymentStatus = "building";
    await render();
    await act(async () => button(copy.stopDeployment).click());
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    deployment.state.isStopping = true;
    await render();
    expect(button(copy.stopping).disabled).toBe(true);
  });

  it("sends one redeploy request and re-enables retry when no build was created", async () => {
    deployment.deploymentStatus = "failed";
    let finish!: (value: string | null) => void;
    redeploy.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await render();
    const retry = button(copy.redeploy);
    await act(async () => { retry.click(); retry.click(); });
    expect(redeploy).toHaveBeenCalledTimes(1);
    expect(button(copy.redeploying).disabled).toBe(true);
    await act(async () => finish(null));
    expect(button(copy.redeploy).disabled).toBe(false);
  });

  it("offers a deployment-only retry only with the server's retained build receipt", async () => {
    deployment.deploymentStatus = "failed";
    await render();
    expect(button(baseDictionary.billing.workspaces.retryDeployment)).toBeUndefined();
    deployment.state.canRetryDeployment = true;
    await render();
    await act(async () => button(baseDictionary.billing.workspaces.retryDeployment).click());
    expect(redeploy).toHaveBeenCalledExactlyOnceWith({ reuseBuild: true });
    expect(button(copy.redeploy)).toBeDefined();
    deployment.deploymentStatus = "cancelled";
    await render();
    expect(button(baseDictionary.billing.workspaces.retryDeployment)).toBeUndefined();
  });

  it("uses the project header and correct configuration link for a local source", async () => {
    deployment.config.localPath = "/workspace/example";
    await render(true);
    expect(host.querySelector("h1")?.textContent).toBe("Example");
    expect(host.querySelector('header nav a')?.getAttribute("href")).toBe("/projects/project/deployments");
    expect(host.querySelector("header")?.textContent).not.toContain("undefined/");
    await act(async () => root.render(<DeploymentConfigurationAction />));
    expect(host.querySelector(`a[href^="/deploy/${encodeProjectSlug("project")}"]`)).not.toBeNull();
  });
});

it("keeps AWS Compose resource details in a keyboard-accessible dialog as the build publishes", async () => {
  deployment.deploymentStatus = "building";
  deployment.state.deploymentSuccess = false;
  deployment.config.deployTarget = "aws";
  deployment.config.awsRelease = {
    kind: "compose", credentialId: "private-credential", region: "eu-west-1",
    compose: { confirmed: true, services: {
      website: { target: "fargate", port: 3000, path: "/", efs: true },
      worker: { target: "fargate" },
      migrate: { target: "job" },
      orders: { target: "postgres", storageGiB: 30 },
      cache: { target: "valkey" },
    } },
  };
  await act(async () => root.render(<DeploymentDetails />));
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
  expect(trigger.textContent).toContain("5 services");
  expect(trigger.textContent).toContain(copy.viewResources);
  expect(trigger.querySelectorAll("img")).toHaveLength(3);
  expect(host.textContent).toContain("eu-west-1");
  expect(host.textContent).toContain(copy.totalTime);
  expect(host.textContent).not.toContain("30 GiB");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  trigger.focus();
  await act(async () => trigger.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(document.activeElement).toBe(dialog);
  expect(dialog.textContent).toContain("ECS Fargate");
  expect(dialog.textContent).toContain("30 GiB");
  expect(dialog.textContent).toContain("Shared files");
  expect(dialog.textContent).toContain("Application Load Balancer");
  expect(dialog.textContent).not.toContain("private-credential");
  expect(dialog.querySelector("a")).toBeNull();
  deployment.state.publishedUrl = "https://app.example.org";
  await act(async () => root.render(<DeploymentDetails key="published" />));
  // A different deployment starts with its resource dialog closed.
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const published = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
  published.focus();
  await act(async () => published.click());
  const publishedDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(publishedDialog.querySelector("a")?.href).toBe("https://app.example.org/");
  await act(async () => {
    publishedDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(published);
});

it("shows each AWS Compose service on the correct host and path after publication", () => {
  const config = { ...DEFAULT_CONFIG, deployTarget: "aws" as const,
    awsRelease: { kind: "compose" as const, credentialId: "aws", region: "us-east-1",
      compose: { confirmed: true, services: {
        web: { target: "fargate" as const, path: "/", port: 80 },
        api: { target: "fargate" as const, path: "/v2", port: 4000 },
        admin: { target: "fargate" as const, path: "/", port: 5000, hostnames: ["admin.example.org", "admin.example.net"] },
        db: { target: "postgres" as const },
      } },
    },
  };
  expect(getDeploymentSites(config, [], "test")).toEqual([]);
  expect(getDeploymentSites(config, [], "test", "https://app.example.org").map(site => site.url)).toEqual([
    "https://app.example.org/", "https://app.example.org/v2", "https://admin.example.org/", "https://admin.example.net/",
  ]);
});
