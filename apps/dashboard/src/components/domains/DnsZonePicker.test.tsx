// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { getCredentialProvider } from "@repo/core";
import { DnsZonePicker } from "./DnsZonePicker";

const h = vi.hoisted(() => ({ inspect: vi.fn(), list: vi.fn(), zones: vi.fn(), role: vi.fn(), create: vi.fn(), update: vi.fn(), authorize: vi.fn(), browserAuth: false }));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: {
    list: h.list,
    create: h.create,
    update: h.update,
    providers: async () => ({ data: ["cloudflare", "digitalocean"].map(id => ({...getCredentialProvider(id), authorization: { available: h.browserAuth }})) }),
  },
}));
vi.mock("@/lib/authorize-connection", () => ({ authorizeConnection: h.authorize }));
vi.mock("@/lib/api/dns", () => ({ dnsApi: { inspectRoute: h.inspect, listCredentialZones: h.zones, listProviders: async () => ({ data: [{name:"cloudflare"}, {name:"digitalocean"}] }) } }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { getActiveMemberRole: h.role } },
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

let root: Root;
let host: HTMLDivElement;
function inlineButton(name: string) {
  return [...host.querySelectorAll("button")].find(button => button.textContent === name);
}
async function fillConnectionName(value: string) {
  const input = host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function openDomains() {
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Choose domain"]')!.click());
}
async function chooseDomain(name: string) {
  await openDomains();
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find(option => option.textContent === name)!.click());
}
async function chooseKind(kind: "root" | "subdomain") {
  await act(async () => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${kind}"]`)!.click());
}
beforeEach(() => {
  vi.clearAllMocks();
  h.browserAuth = false;
  h.inspect.mockResolvedValue({ records: [] });
  h.role.mockResolvedValue({ data: { role: "admin" } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps the mail hostname in token setup without looking up a deployment route", async () => {
  h.browserAuth = true;
  h.list.mockResolvedValue({ data: [] });
  const preview = vi.fn(() => null);
  await act(async () => root.render(
    <DnsZonePicker providerId="cloudflare" hostname="news.example.com" renderRecords={preview} />,
  ));
  expect(host.textContent).toContain("OpenShip checks the DNS records for news.example.com");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await fillConnectionName("Mail");
  await act(async () => inlineButton("Use API token")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("news.example.com");
  expect(dialog.querySelector<HTMLInputElement>('input[id$="-name"]')?.value).toBe("Mail");
  expect(h.zones).not.toHaveBeenCalled();
  expect(h.inspect).not.toHaveBeenCalled();
  expect(h.create).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});

it("uses the returned connection and preserves an entered hostname under the most specific zone", async () => {
  h.browserAuth = true;
  h.list.mockResolvedValue({ data: [] });
  h.zones.mockResolvedValue({
    data: [
      { id: "parent", name: "example.com" },
      { id: "child", name: "team.example.com" },
    ],
  });
  const choose = vi.fn();
  await act(async () =>
    root.render(
      <DnsZonePicker providerId="cloudflare"
        hostname=" App.Team.Example.Com. "
        onChoose={choose}
        onClear={vi.fn()}
      />,
    ),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(h.authorize).not.toHaveBeenCalled();
  await fillConnectionName("Production");
  await act(async () => inlineButton("Use API token")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector<HTMLInputElement>('input[id$="-name"]')?.value).toBe("Production");
  expect(dialog.querySelector('[aria-label="DNS provider"]')).toBeNull();
  h.create.mockResolvedValue({ data: {id: "returned-id", name: "Production", provider: "cloudflare", status: "active", publicFields: {}} });
  expect(dialog.querySelector('[aria-pressed]')).toBeNull();
  expect(dialog.querySelector("a")?.getAttribute("href")).toBe("https://dash.cloudflare.com/?to=/:account/api-tokens");
  const token = dialog.querySelector<HTMLInputElement>('input[placeholder="cfat_…"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "test-token");
    token.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ provider: "cloudflare", name: "Production", values: { apiToken: "test-token", manageDns: "on", manageWorkers: "off", readBilling: "off" } }));
  expect(h.zones).toHaveBeenCalledExactlyOnceWith("returned-id");
  expect(host.querySelector<HTMLInputElement>('input[placeholder="app"]')?.value).toBe("app");
  expect(host.querySelector("output")?.textContent).toBe("app.team.example.com");
  expect(choose).not.toHaveBeenCalled();
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "Use hostname")!
      .click(),
  );
  expect(choose).toHaveBeenCalledExactlyOnceWith("app.team.example.com", "returned-id");
});

it("enables DNS on the chosen Workers token and reads the selected zone without reconnecting", async () => {
  const account = { id: "existing", name: "Production", provider: "cloudflare", status: "active",
    publicFields: { manageDns: "off", manageWorkers: "on" } };
  h.list.mockResolvedValue({ data: [account] });
  h.update.mockResolvedValue({ data: { ...account, publicFields: { ...account.publicFields, manageDns: "on" } } });
  h.zones.mockResolvedValue({ data: [{ id: "actual-zone", name: "shop.example" }] });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker providerId="cloudflare" hosted hostname="" onChoose={choose} onClear={vi.fn()} />));
  expect(h.zones).not.toHaveBeenCalled();
  await act(async () => inlineButton("Enable DNS")!.click());
  expect(h.update).toHaveBeenCalledExactlyOnceWith("existing", { values: { manageDns: "on" } });
  await chooseDomain("shop.example");
  expect(h.inspect).toHaveBeenCalledExactlyOnceWith("existing", "shop.example", "CNAME", undefined, "actual-zone");
  await chooseKind("root");
  expect(choose).toHaveBeenCalledExactlyOnceWith("shop.example", "existing");
  expect(h.authorize).not.toHaveBeenCalled();
  expect(h.create).not.toHaveBeenCalled();
});

it("waits for a choice when the workspace has several connections", async () => {
  h.list.mockResolvedValue({
    data: [
      { id: "work", name: "Work", provider: "cloudflare", status: "active", publicFields: { email: "work@example.org" } },
      { id: "personal", name: "Personal", provider: "cloudflare", status: "active" },
    ],
  });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "personal.example" }] });
  await act(async () =>
    root.render(<DnsZonePicker providerId="cloudflare" hostname="" onChoose={vi.fn()} onClear={vi.fn()} />),
  );
  expect(h.zones).not.toHaveBeenCalled();
  const domain = () => host.querySelector<HTMLButtonElement>('button[aria-label="Choose domain"]');
  expect(domain()?.disabled).toBe(true);
  expect([...host.querySelectorAll("label")].map(label => label.textContent)).toEqual(["Connection", "Domain"]);
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click(),
  );
  expect(document.querySelector('[role="option"]')?.textContent).toContain("work@example.org");
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.textContent === "Personal")!
      .click(),
  );
  expect(h.zones).toHaveBeenCalledExactlyOnceWith("personal");
  expect(domain()?.disabled).toBe(false);
  await openDomains();
  expect(document.querySelector('[role="option"]')?.textContent).toBe("personal.example");
});

it("keeps the zones available after selecting the current connection again", async () => {
  h.list.mockResolvedValue({
    data: [{ id: "work", name: "Work", provider: "cloudflare", status: "active" }],
  });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  const close = vi.fn();
  await act(async () =>
    root.render(<DnsZonePicker providerId="cloudflare" hostname="app" onChoose={vi.fn()} onClear={close} />),
  );
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click(),
  );
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(host.querySelector("output")?.textContent).toBe("app.example.com");
  expect(h.zones).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
});

it("clears the saved route when switching between connections that share a zone", async () => {
  h.list.mockResolvedValue({ data: ["work", "personal"].map(id => ({
    id, name: id, provider: "cloudflare", status: "active",
  })) });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  const clear = vi.fn();
  await act(async () => root.render(<DnsZonePicker providerId="cloudflare"
    hostname="app.example.com" initialConnectionId="work" onClear={clear} onChoose={vi.fn()} />));
  expect(host.querySelector("output")?.textContent).toBe("app.example.com");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click());
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    .find(option => option.textContent === "personal")!.click());
  expect(h.zones).toHaveBeenLastCalledWith("personal");
  expect(clear).toHaveBeenCalledOnce();
  expect(host.querySelector("output")).toBeNull();
});

it("requires another choice if the saved connection is no longer active", async () => {
  h.list.mockResolvedValue({ data: [{ id: "other", name: "Other", provider: "cloudflare", status: "active" }] });
  const clear = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare"
    hostname="app.example.com" initialConnectionId="gone" onClear={clear} onChoose={vi.fn()} />));
  expect(h.zones).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalledOnce();
});

it("requires a subdomain when the DNS provider cannot route a CloudFront zone apex", async () => {
  h.list.mockResolvedValue({ data: [{ id: "do", name: "Team", provider: "digitalocean", status: "active" }] });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  await act(async () => root.render(<DnsZonePicker hosted providerId="digitalocean" hostname="" onChoose={vi.fn()} onClear={vi.fn()} />));
  const choose = vi.fn();
  const clear = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="digitalocean" hostname="" onChoose={choose} onClear={clear} />));
  await chooseDomain("example.com");
  expect(choose).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalled();
  const input = host.querySelector<HTMLInputElement>('input[placeholder="app"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "app");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  expect(choose).toHaveBeenCalledExactlyOnceWith("app.example.com", "do");
});

it("keeps discovery-only connections usable for hostname selection outside automatic setup", async () => {
  h.role.mockResolvedValue({ data: { role: "member" } });
  h.list.mockResolvedValue({ data: [{
    id: "zones", name: "Domains", provider: "cloudflare", status: "active",
    publicFields: { authorization: "oauth", dnsAccess: "discovery" },
  }] });
  h.zones.mockResolvedValue({ data: [{ id: "site", name: "example.com" }] });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker providerId="cloudflare" hostname="app"
    onChoose={choose} onClear={vi.fn()} />));
  expect(h.zones).not.toHaveBeenCalled();
  await act(async () => root.render(<DnsZonePicker autoConfigure={false} providerId="cloudflare"
    hostname="app" onChoose={choose} onClear={vi.fn()} />));
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Use hostname")!.click());
  expect(choose).toHaveBeenCalledExactlyOnceWith("app.example.com", "zones");
});

it("uses browser consent to connect the selected provider, then lists its domains inline", async () => {
  h.browserAuth = true;
  h.list.mockResolvedValue({ data: [] });
  h.zones.mockResolvedValue({ data: [{ id: "site", name: "example.com" }] });
  h.authorize.mockResolvedValue({ id: "granted", name: "Cloudflare", provider: "cloudflare", status: "active", publicFields: { dnsAccess: "manage" } });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare" hostname="" onChoose={choose} onClear={vi.fn()} />));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(h.authorize).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>('input[id$="-name"]')?.value).toBe("");
  expect(inlineButton("Connect Cloudflare")!.disabled).toBe(true);
  await fillConnectionName("  Team DNS  ");
  await act(async () => inlineButton("Connect Cloudflare")!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(h.authorize).toHaveBeenCalledWith("cloudflare", "Team DNS", expect.any(AbortSignal), expect.any(String), undefined, "manage");
  expect(h.zones).toHaveBeenCalledWith("granted");
  await chooseDomain("example.com");
  expect(choose).not.toHaveBeenCalled();
  expect(host.querySelector('input[placeholder="app"]')).toBeNull();
  await chooseKind("root");
  expect(choose).toHaveBeenCalledWith("example.com", "granted");
});

it("retries immediately after cancelling and ignores the late authorization response", async () => {
  h.browserAuth = true;
  h.list.mockResolvedValue({ data: [] });
  h.zones.mockResolvedValue({ data: [] });
  const account = { provider: "cloudflare", status: "active", name: "Cloudflare", publicFields: { dnsAccess: "manage" } };
  let finishCancelled!: (value: unknown) => void;
  h.authorize
    .mockImplementationOnce(() => new Promise(resolve => { finishCancelled = resolve; }))
    .mockResolvedValueOnce({ ...account, id: "retry" });
  await act(async () => root.render(
    <DnsZonePicker providerId="cloudflare" hostname="" onChoose={vi.fn()} onClear={vi.fn()} />,
  ));
  await fillConnectionName("Team DNS");
  await act(async () => inlineButton("Connect Cloudflare")!.click());
  const signal = h.authorize.mock.calls[0][2] as AbortSignal;
  await act(async () => inlineButton("Cancel")!.click());
  expect(signal.aborted).toBe(true);
  await act(async () => inlineButton("Connect Cloudflare")!.click());
  await act(async () => finishCancelled({ ...account, id: "cancelled" }));
  expect(h.zones).toHaveBeenCalledExactlyOnceWith("retry");
});

it("offers retry after a failed connection check and leaves a cancelled connection closed", async () => {
  h.list.mockRejectedValueOnce(new Error("Workspace unavailable")).mockResolvedValue({ data: [] });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="digitalocean"
    hostname="" onChoose={choose} onClear={vi.fn()} />));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => inlineButton("Retry")!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(inlineButton("Connect DigitalOcean")).toBeUndefined();
  expect(host.textContent).toContain("Browser authorization is unavailable");
  await act(async () => inlineButton("Use API token")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Connect DigitalOcean");
  expect(dialog.querySelector<HTMLInputElement>('input[id$="-name"]')?.value).toBe("");
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(h.zones).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
  await act(async () => inlineButton("Use API token")!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Connect DigitalOcean");
});


it("keeps a denied grant inline and retries with discovery access for a read-only picker", async () => {
  h.browserAuth = true;
  h.list.mockResolvedValue({ data: [] });
  h.zones.mockResolvedValue({ data: [{ id: "site", name: "example.com" }] });
  h.authorize.mockRejectedValueOnce(new Error("Access denied"))
    .mockResolvedValueOnce({ id: "discovery", provider: "cloudflare", name: "Cloudflare", status: "active", publicFields: {dnsAccess: "discovery"} });
  await act(async () => root.render(<DnsZonePicker providerId="cloudflare" autoConfigure={false}
    hostname="" onChoose={vi.fn()} onClear={vi.fn()} />));
  await fillConnectionName("Discovery");
  await act(async () => inlineButton("Connect Cloudflare")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Access denied");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(h.zones).not.toHaveBeenCalled();
  await act(async () => inlineButton("Connect Cloudflare")!.click());
  expect(h.authorize).toHaveBeenLastCalledWith("cloudflare", "Discovery", expect.any(AbortSignal), expect.any(String), undefined, undefined);
  expect(h.zones).toHaveBeenCalledExactlyOnceWith("discovery");
});

it("shows an occupied hostname's current targets and asks before replacing the reviewed record", async () => {
  const replacement = "a".repeat(64);
  h.list.mockResolvedValue({ data: [{ id: "team", provider: "cloudflare", name: "Team", status: "active" }] });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  h.inspect.mockResolvedValueOnce({ records: [{ type: "A", target: "192.0.2.18" }], replacement })
    .mockResolvedValueOnce({ records: [] });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare" hostname="" onChoose={choose} onClear={vi.fn()} />));
  await chooseDomain("example.com");
  expect(h.inspect).toHaveBeenCalledWith("team", "example.com", "CNAME", undefined, "zone");
  expect(inlineButton("Replace on deploy")).toBeUndefined();
  await chooseKind("root");
  expect(host.textContent).toContain("192.0.2.18");
  expect(choose).not.toHaveBeenCalled();
  await act(async () => inlineButton("Replace on deploy")!.click());
  expect(choose).toHaveBeenCalledExactlyOnceWith("example.com", "team", replacement);
  await act(async () => inlineButton("Use a subdomain")!.click());
  const label = host.querySelector<HTMLInputElement>('input[placeholder="app"]')!;
  expect(document.activeElement).toBe(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(label, "docs");
    label.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  expect(choose).toHaveBeenLastCalledWith("docs.example.com", "team");
  expect(host.textContent).not.toContain("192.0.2.18");
});

it("keeps inspection failures and ambiguous records out of the saved route", async () => {
  h.list.mockResolvedValue({ data: [{ id: "team", provider: "cloudflare", name: "Team", status: "active" }] });
  h.zones.mockResolvedValue({ data: Array.from({length: 7}, (_, i) => ({ id: String(i), name: `site${i}.dev` })) });
  h.inspect.mockRejectedValueOnce(new Error("Provider unavailable")).mockResolvedValueOnce({
    records: [{type: "A", target: "192.0.2.1"}, {type: "AAAA", target: "2001:db8::1"}],
  });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare" hostname="" onChoose={choose} onClear={vi.fn()} />));
  await openDomains();
  const search = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "site3");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Provider unavailable");
  await act(async () => inlineButton("Retry")!.click());
  await chooseKind("root");
  expect(host.textContent).toContain("2001:db8::1");
  expect(inlineButton("Replace on deploy")).toBeUndefined();
  expect(choose).not.toHaveBeenCalled();
});

it.each(["authorized", "restricted"])("retains the domain through denied access and rechecks it using returned credential %s", async returnedId => {
  h.browserAuth = true;
  const account = { id: "restricted", name: "Team", provider: "cloudflare", status: "active", publicFields: { authorization: "oauth", dnsAccess: "manage" } };
  h.list.mockResolvedValue({ data: [account] });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  h.inspect.mockRejectedValueOnce(new ApiError(403, "Forbidden", {code: "DNS_ZONE_ACCESS_DENIED"}))
    .mockResolvedValueOnce({ records: [] });
  h.authorize.mockResolvedValueOnce({ ...account, id: returnedId });
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare" hostname="" onChoose={choose} onClear={vi.fn()} />));
  await chooseDomain("example.com");
  expect(host.querySelector('button[aria-label="Choose domain"]')?.textContent).toBe("example.com");
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("DNS records for example.com");
  expect(h.authorize).not.toHaveBeenCalled();
  expect(host.querySelector('input[value="root"]')).toBeNull();
  expect(host.querySelector('input[placeholder="app"]')).toBeNull();
  expect(choose).not.toHaveBeenCalled();
  // OAuth creates a new grant, so this name must differ from the rejected account.
  await fillConnectionName("Team DNS");
  await act(async () => inlineButton("Reconnect provider")!.click());
  expect(h.inspect).toHaveBeenLastCalledWith(returnedId, "example.com", "CNAME", undefined, "zone");
  expect(choose).not.toHaveBeenCalled();
  await chooseKind("root");
  expect(choose).toHaveBeenCalledExactlyOnceWith("example.com", returnedId);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("shows choices only for the last selected zone and ignores a late access denial from the previous zone", async () => {
  h.list.mockResolvedValue({ data: [{ id: "team", name: "Team", provider: "cloudflare", status: "active" }] });
  h.zones.mockResolvedValue({ data: [{ id: "one", name: "old.example" }, { id: "two", name: "new.example" }] });
  let deny!: (reason: Error) => void;
  h.inspect.mockImplementationOnce(() => new Promise((_, reject) => { deny = reject; }));
  const choose = vi.fn();
  const clear = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare" hostname="" onChoose={choose} onClear={clear} />));
  await chooseDomain("old.example");
  expect(host.querySelector('input[value="root"]')).toBeNull();
  expect(host.querySelector('input[placeholder="app"]')).toBeNull();
  await chooseDomain("new.example");
  expect(choose).not.toHaveBeenCalled();
  await chooseKind("root");
  expect(choose).toHaveBeenCalledExactlyOnceWith("new.example", "team");
  clear.mockClear();
  await act(async () => deny(new ApiError(403, "Forbidden", { code: "DNS_ZONE_ACCESS_DENIED" })));
  expect(clear).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector<HTMLInputElement>('input[value="root"]')!.checked).toBe(true);
});

it.each(["user", "account", undefined])("prefers the selected domain's account and rechecks the saved %s token", async (tokenOwner) => {
  const zoneAccountId = "b".repeat(32);
  const accountUrl = `https://dash.cloudflare.com/${zoneAccountId}/api-tokens`;
  const connection = { id: "team", name: "Team", provider: "cloudflare", publicFields: { accountId: "a".repeat(32) }, status: "active" };
  h.list.mockResolvedValue({ data: [connection] });
  h.zones.mockResolvedValue({ data: [{ id: "zone", name: "example.com", accountId: zoneAccountId }] });
  h.inspect.mockRejectedValueOnce(new ApiError(403, "Forbidden", { code: "DNS_ZONE_ACCESS_DENIED", dnsRead: "records", tokenOwner }));
  const choose = vi.fn();
  await act(async () => root.render(<DnsZonePicker hosted providerId="cloudflare" hostname="" onChoose={choose} onClear={vi.fn()} />));
  await chooseDomain("example.com");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Cloudflare listed example.com");
  expect(host.textContent).toContain("All Domains");
  expect([...host.querySelectorAll<HTMLAnchorElement>("a")].map(a => a.href)).toEqual(
    tokenOwner === "account" ? [accountUrl] : [accountUrl, "https://dash.cloudflare.com/profile/api-tokens"],
  );
  await act(async () => inlineButton("Manage connection")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector("a")?.getAttribute("href")).toBe(accountUrl);
  if (tokenOwner === "user") {
    h.update.mockResolvedValue({ data: connection });
    const token = dialog.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "cfat_fixture");
      token.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(h.update).toHaveBeenCalledExactlyOnceWith("team", expect.objectContaining({
      values: expect.objectContaining({ apiToken: "cfat_fixture" }),
    }));
  } else {
    await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(host.querySelector('input[value="root"]')).toBeNull();
    await act(async () => inlineButton("Check again")!.click());
    expect(h.update).not.toHaveBeenCalled();
  }
  expect(h.inspect).toHaveBeenLastCalledWith("team", "example.com", "CNAME", undefined, "zone");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await chooseKind("root");
  expect(choose).toHaveBeenCalledExactlyOnceWith("example.com", "team");
  expect(h.create).not.toHaveBeenCalled();
  expect(h.authorize).not.toHaveBeenCalled();
});

it.each([true, false])("restores the zone list using only the needed grants (DNS management %s)", async (autoConfigure) => {
  h.list.mockResolvedValue({ data: [{ id: "team", name: "Team", provider: "cloudflare", publicFields: {}, status: "active" }] });
  h.zones.mockRejectedValueOnce(new ApiError(403, "Forbidden", { code: "DNS_ZONES_ACCESS_DENIED", dnsRead: "zones", tokenOwner: "account" }))
    .mockResolvedValue({ data: [{ id: "zone", name: "example.com" }] });
  await act(async () => root.render(<DnsZonePicker providerId="cloudflare" autoConfigure={autoConfigure} hostname="" onChoose={vi.fn()} onClear={vi.fn()} />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("list your zones");
  expect(host.textContent?.includes("DNS Edit")).toBe(autoConfigure);
  expect(host.querySelector("a")?.getAttribute("href")).toBe("https://dash.cloudflare.com/?to=/:account/api-tokens");
  await act(async () => inlineButton("Check again")!.click());
  await chooseDomain("example.com");
  await chooseKind("root");
  expect(h.zones).toHaveBeenCalledTimes(2);
  expect(h.zones).toHaveBeenLastCalledWith("team");
  expect(h.update).not.toHaveBeenCalled();
});
