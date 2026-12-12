// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { projectDomainCapabilities } from "@repo/core";
import { DomainSettings } from "./DomainSettings";

const dns = vi.hoisted(() => ({ inspect: vi.fn(), list: vi.fn(), zones: vi.fn() }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: { list: dns.list, providers: async () => ({ data: [] }) },
}));
vi.mock("@/lib/api/dns", () => ({
  dnsApi: { inspectRoute: dns.inspect, listCredentialZones: dns.zones },
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { getActiveMemberRole: async () => ({ data: { role: "owner" } }) } },
}));
const api = vi.hoisted(() => ({
  getHostingDomains: vi.fn(),
  retryHostingDomainVerification: vi.fn(),
  attachHostingDomain: vi.fn(),
  setHostingPrimaryDomain: vi.fn(),
  detachHostingDomain: vi.fn(),
  hostingDomainDns: vi.fn(),
  configureHostingDomainDns: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ projectsApi: api, getApiErrorMessage: (err: Error) => err.message }));
const invalidate = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useProjectEndpoints", () => ({ invalidateProjectCaches: invalidate }));

const state = vi.hoisted(() => ({
  kind: "static",
  worker: false,
  url: "https://assigned.cloudfront.net",
  providerUrl: undefined as string | undefined,
}));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({
    projectData: {
      id: "p",
      providerUrl: state.providerUrl,
      activeDeploymentId: "release",
      ...(state.worker
        ? { deployTarget: "cloudflare", cloudflareRelease: { kind: state.kind, credentialId: "account" } }
        : { deployTarget: "aws", awsRelease: { kind: state.kind } }),
    },
    access: { url: state.url },
  }),
}));

let box: HTMLDivElement;
let root: Root;
const url = "https://assigned.cloudfront.net";
const site = {
  domain: "assigned.cloudfront.net",
  aliases: [],
  revision: "one",
  pending: false,
  certificateSetup: { kind: "acm", consoleUrl: "https://console.aws.amazon.com/acm/" },
  consoleUrl: "https://console.aws.amazon.com/cloudfront/",
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  state.kind = "static";
  state.worker = false;
  state.url = url;
  state.providerUrl = undefined;
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  box.remove();
  vi.unstubAllGlobals();
});

it.each(["static", "node"])("attaches a hostname to a live %s CloudFront URL without a redeploy", async (kind) => {
  state.kind = kind;
  const host = "site.example.com";
  api.getHostingDomains.mockResolvedValueOnce(site).mockResolvedValue({ ...site, aliases: [host] });
  api.attachHostingDomain.mockResolvedValue({ ...site, aliases: [host], pending: true });
  api.hostingDomainDns.mockResolvedValue({
    hostname: host,
    target: site.domain,
    record: "CNAME",
    state: "manual",
  });
  await act(async () => root.render(<DomainSettings />));
  expect(box.querySelector("a")?.href).toBe(url + "/");
  const button = [...box.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Add domain"),
  )!;
  await act(async () => button.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const form = box.querySelector("form")!;
  expect(box.textContent).toContain("Cloudflare");
  expect(box.textContent).toContain("DigitalOcean");
  expect(box.textContent).not.toContain("ARN");
  await act(async () => box.querySelector<HTMLInputElement>('input[value="manual"]')!.click());
  const input = box.querySelector<HTMLInputElement>('input[type="text"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, host);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(api.attachHostingDomain).toHaveBeenCalledWith("p", {
    hostname: host,
    revision: "one",
  });
  expect(box.textContent).toContain(host);
  expect(box.textContent).toContain("CNAME");
  expect(box.querySelector(`a[href="https://${host}"]`)?.getAttribute("aria-label")).toBe("Visit");
});
it("leaves a URL-only release usable without requesting distribution controls", async () => {
  state.kind = "node";
  state.url = "https://example.lambda.test";
  await act(async () => root.render(<DomainSettings />));
  expect(box.textContent).toContain("example.lambda.test");
  expect(box.textContent).not.toContain("Add domain");
  expect(api.getHostingDomains).not.toHaveBeenCalled();
});
it("selects routing controls from the delivery target, including registered cloud VMs", () => {
  expect(projectDomainCapabilities({ deployTarget: "server" })).toMatchObject({
    routing: true,
    selfHostedEdge: true,
  });
  expect(projectDomainCapabilities({ workspaceId: "space" })).toMatchObject({
    routing: true,
    selfHostedEdge: false,
  });
  expect(projectDomainCapabilities({ awsRelease: { kind: "static" } })).toEqual({
    hosting: "provider",
    customDomains: true,
    routing: false,
    selfHostedEdge: false,
  });
  expect(projectDomainCapabilities({ awsRelease: { kind: "node" } }).customDomains).toBe(true);
});

it("shows the confirmed custom route first and keeps the distribution address available", async () => {
  state.providerUrl = url;
  state.url = "https://app.example.com";
  api.getHostingDomains.mockResolvedValue({ ...site, aliases: ["extra.example.com", "app.example.com"] });
  await act(async () => root.render(<DomainSettings />));
  const links = Array.from(box.querySelectorAll('a[aria-label="Visit"]'), link => link.getAttribute("href"));
  expect(links).toEqual([state.url, "https://extra.example.com", url]);
});

it("shows a new domain before AWS attaches it and keeps the active address available", async () => {
  api.getHostingDomains.mockResolvedValue({ ...site, verification: {
    phase: "certificate", hostnames: ["new.example.org"], detail: "ACM · PENDING_VALIDATION",
  } });
  await act(async () => root.render(<DomainSettings />));
  expect(box.textContent).toContain("new.example.org");
  expect(box.textContent).toContain("Verifying HTTPS certificate");
  expect(box.textContent).not.toContain("ACM · PENDING_VALIDATION");
  expect(box.textContent).toContain("View logs");
  expect(Array.from(box.querySelectorAll('a[aria-label="Visit"]'), a => a.getAttribute("href"))).toEqual([url]);
});

it("shows the manual certificate CNAME without presenting it as a traffic record", async () => {
  const hostname = "manual.example.org";
  const record = { hostname, name: "_proof.manual.example.org", value: "_value.acm-validations.aws" };
  api.getHostingDomains.mockResolvedValue({ ...site, verification: {
    phase: "certificate", hostnames: ["app.example.org", hostname], validationRecords: [record],
  } });
  await act(async () => root.render(<DomainSettings />));
  expect(box.textContent).toContain("verify manual.example.org for HTTPS");
  expect(box.textContent).toContain(record.name);
  expect(box.textContent).toContain(record.value);
  expect(box.textContent).not.toContain("Routes _proof");
  expect(api.hostingDomainDns).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it("refreshes project links after creating the first traffic record from Domains & Routes", async () => {
  const hostname = "app.example.org";
  const attached = { ...site, aliases: [hostname] };
  const info = { hostname, target: site.domain, record: "CNAME", state: "missing", canCreate: true };
  api.getHostingDomains.mockResolvedValueOnce(attached).mockResolvedValue({ ...attached, primaryHostname: hostname });
  api.hostingDomainDns.mockResolvedValue(info);
  api.configureHostingDomainDns.mockResolvedValue({ ...info, state: "configured", canCreate: false });
  const button = (text: string) => [...box.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
  await act(async () => root.render(<DomainSettings />));
  await act(async () => button("DNS records").click());
  await act(async () => button("Create DNS record").click());
  expect(api.configureHostingDomainDns).toHaveBeenCalledWith("p", hostname, false);
  expect(invalidate).toHaveBeenCalledExactlyOnceWith("p");
  expect(box.querySelector('a[aria-label="Visit"]')?.getAttribute("href")).toBe("https://" + hostname);
});

it("acknowledges one retry immediately and polls even if the first read fails", async () => {
  vi.useFakeTimers();
  const host = "retry.example.org";
  const failed = { ...site, verification: { hostnames: [host], phase: "failed" } };
  api.getHostingDomains.mockResolvedValueOnce(failed)
    .mockRejectedValueOnce(new Error("temporary outage"))
    .mockResolvedValue({ ...site, aliases: [host], primaryHostname: host });
  api.retryHostingDomainVerification.mockResolvedValue({ queued: true, phase: "certificate" });
  await act(async () => root.render(<DomainSettings />));
  const button = [...box.querySelectorAll("button")].find(b => b.textContent?.includes("Retry routing"))!;
  const initialRead = api.getHostingDomains.mock.calls[0][1];
  await act(async () => { button.click(); button.click(); });
  expect(api.retryHostingDomainVerification).toHaveBeenCalledTimes(1);
  expect(initialRead.aborted).toBe(true);
  expect(box.textContent).not.toContain("Retry routing");
  expect(box.textContent).toContain("temporary outage");
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(box.textContent).not.toContain("temporary outage");
  expect(box.querySelector(`a[href="https://${host}"]`)).not.toBeNull();
});

it("retries verification, survives a transient read error and refreshes the primary link once", async () => {
  vi.useFakeTimers();
  const host = "new.example.org";
  api.getHostingDomains
    .mockResolvedValueOnce({ ...site, verification: { phase: "failed", hostnames: [host] } })
    .mockResolvedValueOnce({ ...site, verification: { phase: "edge", hostnames: [host] } })
    .mockRejectedValueOnce(new Error("temporary error"))
    .mockResolvedValue({ ...site, aliases: [host], primaryHostname: host });
  api.retryHostingDomainVerification.mockResolvedValue({ queued: true });
  await act(async () => root.render(<DomainSettings />));
  const retry = [...box.querySelectorAll("button")].find(button => button.textContent?.includes("Retry routing"))!;
  await act(async () => retry.click());
  expect(api.retryHostingDomainVerification).toHaveBeenCalledWith("p", host);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(box.textContent).toContain("temporary error");
  expect(invalidate).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(box.textContent).not.toContain("temporary error");
  expect(Array.from(box.querySelectorAll('a[aria-label="Visit"]'), a => a.getAttribute("href"))).toEqual(["https://" + host, url]);
  expect(invalidate).toHaveBeenCalledExactlyOnceWith("p");
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(api.getHostingDomains).toHaveBeenCalledTimes(4);
});


it("shows the Worker alias as primary, confirms removal and falls back to the provider URL", async () => {
  const hostname = "shop.example.org";
  const domain = "app.account.workers.dev";
  const current = {
    domain, primaryHostname: hostname, aliases: [hostname], revision: "live", pending: false,
    consoleUrl: "https://dash.cloudflare.com/",
  };
  const detached = { ...current, primaryHostname: undefined, aliases: [], revision: "after" };
  state.worker = true;
  state.providerUrl = "https://" + domain;
  state.url = "https://" + hostname;
  api.getHostingDomains.mockResolvedValueOnce(current).mockResolvedValue(detached);
  api.detachHostingDomain.mockResolvedValue(detached);
  await act(async () => root.render(<DomainSettings />));
  const visitLinks = () => [...box.querySelectorAll('a[aria-label="Visit"]')].map(a => a.getAttribute("href"));
  expect(visitLinks()).toEqual([state.url, state.providerUrl]);
  expect(box.textContent).not.toMatch(/CloudFront|CNAME|ACM/);
  expect(api.hostingDomainDns).not.toHaveBeenCalled();

  const button = () => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Remove route")!;
  await act(async () => box.querySelector<HTMLButtonElement>('button[aria-label$=" ' + hostname + '"]')!.click());
  await act(async () => button().click());
  expect(api.detachHostingDomain).not.toHaveBeenCalled();
  await act(async () => button().click());
  expect(api.detachHostingDomain).toHaveBeenCalledWith("p", { hostname, revision: "live" });
  expect(visitLinks()).toEqual([state.providerUrl]);
  expect(invalidate).toHaveBeenCalledWith("p");
});

it("switches the production link to a connected custom domain and suppresses direct links to a disabled provider URL", async () => {
  const hostname = "app.example.org";
  const current = { ...site, aliases: [hostname] };
  const next = { ...current, primaryHostname: hostname, defaultAddressDisabled: true };
  api.getHostingDomains.mockResolvedValueOnce(current).mockResolvedValue(next);
  api.setHostingPrimaryDomain.mockResolvedValue(next);
  await act(async () => root.render(<DomainSettings />));
  await act(async () => box.querySelector<HTMLButtonElement>('button[aria-label$=" ' + hostname + '"]')!.click());
  const primary = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Set as primary"))!;
  await act(async () => primary.click());
  expect(api.setHostingPrimaryDomain).toHaveBeenCalledWith("p", { hostname, revision: site.revision });
  expect([...box.querySelectorAll('a[aria-label="Visit"]')].map(a => a.getAttribute("href"))).toEqual(["https://" + hostname]);
  expect(box.textContent).toContain("Restore default address");
});

it("carries the selected account and exact DNS replacement approval from the shared provider picker", async () => {
  const hostname = "example.org";
  const replacement = "e".repeat(64);
  dns.list.mockResolvedValue({ data: [{
    id: "dns", provider: "cloudflare", status: "active", name: "DNS account", publicFields: { dnsAccess: "manage" },
  }] });
  dns.zones.mockResolvedValue({ data: [{ id: "zone", name: hostname }] });
  dns.inspect.mockResolvedValue({ records: [{ type: "A", target: "192.0.2.1" }], replacement });
  api.getHostingDomains.mockResolvedValue(site);
  api.attachHostingDomain.mockResolvedValue(site);
  await act(async () => root.render(<DomainSettings />));
  const buttons = () => [...box.querySelectorAll("button")];
  await act(async () => buttons().find(b => b.textContent?.includes("Add domain"))!.click());
  const select = async (value: string) => act(async () => box.querySelector<HTMLInputElement>('input[value="' + value + '"]')!.click());
  await select("cloudflare");
  expect(box.querySelector("form form")).toBeNull();
  expect(dns.zones).toHaveBeenCalledWith("dns");
  await act(async () => box.querySelector<HTMLButtonElement>('button[aria-label="Choose domain"]')!.click());
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === hostname)!.click());
  await select("root");
  const submit = () => box.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(submit().disabled).toBe(true);
  await act(async () => buttons().find(b => /Approve replacement/.test(b.textContent!))!.click());
  expect(submit().disabled).toBe(false);
  expect(box.textContent).not.toContain("ARN");
  await act(async () => submit().click());
  expect(api.attachHostingDomain).toHaveBeenCalledWith("p", {
    hostname, dnsCredentialId: "dns", revision: site.revision, replacement,
  });
});

const clickMenu = async (hostname: string, label: string) => {
  await act(async () => box.querySelector<HTMLButtonElement>('button[aria-label$=" ' + hostname + '"]')!.click());
  await clickAction(label);
};
const clickAction = async (label: string) => {
  const button = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
};

it("keeps the default address online until the selected replacement is ready", async () => {
  const hostname = "app.example.org";
  const verification = { hostnames: [hostname], phase: "certificate", replacementHostname: hostname };
  const current = { ...site, verification };
  const queued = { ...site, verification: { ...verification, removeDefaultAfter: hostname } };
  api.getHostingDomains.mockResolvedValueOnce(current).mockResolvedValue(queued);
  api.detachHostingDomain.mockResolvedValue(queued);
  await act(async () => root.render(<DomainSettings />));
  await clickMenu(site.domain, "Remove route");
  expect(api.detachHostingDomain).not.toHaveBeenCalled();
  await clickAction("Remove after verification");
  expect(api.detachHostingDomain).toHaveBeenCalledWith("p", { hostname: site.domain, revision: "one" });
  expect(box.textContent).toContain("Removing after verification");
  expect(box.querySelector('a[aria-label="Visit"]')?.getAttribute("href")).toBe(url);
});

it("removes and restores the default from the same domain list without changing service settings", async () => {
  const hostname = "app.example.org";
  const current = { ...site, aliases: [hostname], primaryHostname: hostname };
  const disabled = { ...current, defaultAddressDisabled: true, revision: "two" };
  api.getHostingDomains.mockResolvedValueOnce(current).mockResolvedValue(disabled);
  api.detachHostingDomain.mockResolvedValue(disabled);
  await act(async () => root.render(<DomainSettings />));
  await clickMenu(site.domain, "Remove route");
  await clickAction("Remove route");
  expect(api.detachHostingDomain).toHaveBeenCalledWith("p", { hostname: site.domain, revision: "one" });
  expect(box.textContent).not.toContain(site.domain);
  api.attachHostingDomain.mockResolvedValue(current);
  api.getHostingDomains.mockResolvedValue(current);
  await clickAction("Restore default address");
  expect(api.attachHostingDomain).toHaveBeenCalledWith("p", { hostname: site.domain, revision: "two" });
  expect(box.textContent).toContain(site.domain);
});

it("lets users remove a failed custom setup without exposing a legacy query", async () => {
  const hostname = "app.example.org";
  api.getHostingDomains.mockResolvedValueOnce({ ...site, verification: {
    hostnames: [hostname], phase: "failed", detail: "host: Failed query: insert into private_table params: private_id",
  } }).mockResolvedValue(site);
  api.detachHostingDomain.mockResolvedValue(site);
  await act(async () => root.render(<DomainSettings />));
  expect(box.textContent).not.toMatch(/private_id|private_table|Failed query/i);
  await clickMenu(hostname, "Remove route");
  await clickAction("Remove route");
  expect(api.detachHostingDomain).toHaveBeenCalledWith("p", { hostname, revision: "one" });
  expect(box.textContent).not.toContain(hostname);
});

it("offers a direct retry instead of blocking removal with a failed replacement", async () => {
  const hostname = "failed.example.org";
  api.getHostingDomains.mockResolvedValue({
    ...site, aliases: [hostname], verification: { hostnames: [hostname], phase: "failed" },
  });
  api.retryHostingDomainVerification.mockResolvedValue({ queued: true });
  await act(async () => root.render(<DomainSettings />));
  await clickMenu(site.domain, "Remove route");
  const modal = box.querySelector('[role="dialog"]')!;
  expect(modal.textContent).toContain(hostname);
  await act(async () => [...modal.querySelectorAll("button")].find(b => b.textContent === "Retry routing")!.click());
  expect(api.retryHostingDomainVerification).toHaveBeenCalledWith("p", hostname);
  expect(api.detachHostingDomain).not.toHaveBeenCalled();
});
