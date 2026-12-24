// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CREDENTIAL_PROVIDERS, getCredentialProvider } from "@repo/core";
import { baseDictionary } from "@/i18n";
import { Connections } from "./Connections";
import { GitProviderSettings } from "./GitProviderSettings";

const h = vi.hoisted(() => ({
  providers: vi.fn(),
  list: vi.fn(),
  verify: vi.fn(),
  remove: vi.fn(),
  showToast: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  search: new URLSearchParams(),
}));
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (notify: () => void) => {
    window.addEventListener("popstate", notify);
    return () => window.removeEventListener("popstate", notify);
  };
  return {
    useSearchParams: () =>
      new URLSearchParams(useSyncExternalStore(subscribe, () => h.search.toString())),
    useRouter: () => ({ replace: h.replace, back: h.back }),
  };
});
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ selfHosted: true }) }));
vi.mock("./GitHubConnection", () => ({ GitHubConnection: () => <div>GitHub connection</div> }));
vi.mock("./GitHubSources", () => ({ GitHubSources: () => <div>GitHub App sources</div> }));
vi.mock("./CloneCredentials", () => ({ CloneCredentials: () => <div>Clone credentials</div> }));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: { providers: h.providers, list: h.list, verify: h.verify, remove: h.remove },
}));
vi.mock("@/components/i18n-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/i18n-provider")>()),
  useI18n: () => ({ t: baseDictionary, locale: "en" }),
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: h.showToast }) }));
vi.mock("@/components/credentials/CredentialForm", () => ({
  CredentialForm: ({
    provider,
    cloudflareService,
    onCancel,
    onSaved,
  }: {
    provider: { id: string };
    cloudflareService?: string;
    onCancel: () => void;
    onSaved: (row: { id: string }) => void;
  }) => (
    <form aria-label={provider.id} data-service={cloudflareService}>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
      <button type="button" onClick={() => onSaved({ id: "account/new" })}>
        Save
      </button>
    </form>
  ),
}));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.search = new URLSearchParams();
  const push = window.history.pushState.bind(window.history);
  vi.spyOn(window.history, "pushState").mockImplementation((state, title, url) => {
    push(state, title, url);
    h.search = new URLSearchParams(window.location.search);
    window.dispatchEvent(new Event("popstate"));
  });
  h.providers.mockResolvedValue({
    data: [getCredentialProvider("docker-registry"), getCredentialProvider("gitlab")],
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});
async function render(patch: Record<string, unknown> = {}) {
  h.list.mockResolvedValue({
    data: [
      {
        id: "registry-a",
        provider: "docker-registry",
        name: "Production GHCR",
        selector: "ghcr.io",
        publicFields: { username: "owner" },
        secretsMasked: {},
        status: "active",
        lastVerifiedAt: "2026-10-17T10:00:00Z",
        lastError: null,
        ...patch,
      },
    ],
  });
  await act(async () => root.render(<Connections />));
}

it("groups providers into two card sections and shows status without exposing account details", async () => {
  h.providers.mockResolvedValue({
    data: ["aws-compute", "azure-compute", "docker-registry", "gitlab"].map(getCredentialProvider),
  });
  await render({ provider: "aws-compute", id: "production-2", name: "Production AWS" });
  const cloud = host.querySelector('section[aria-label="Cloud"]')!;
  expect(cloud.querySelectorAll('li a[href$="provider=aws"]')).toHaveLength(1);
  expect(cloud.querySelector('a[href$="provider=aws"] .border-success-solid')).not.toBeNull();
  expect(cloud.querySelector('a[href$="provider=aws"]')?.textContent).toContain("Connected");
  expect(cloud.querySelector('a[href$="provider=azure"]')?.textContent).toContain("Not connected");
  expect(
    host.querySelector('section[aria-label="Other connections"] a')?.getAttribute("href"),
  ).toBe("/settings?tab=connections&provider=docker-registry");
  expect(host.textContent).not.toContain("Production AWS");
  expect(host.querySelectorAll("button,form")).toHaveLength(0);

  h.search.set("provider", "aws");
  await act(async () => root.render(<Connections />));
  expect(host.textContent).toContain("Production AWS");
  expect(
    host.querySelector('a[href="/providers/aws?account=production-2"]'),
  ).not.toBeNull();
  expect(host.textContent).not.toContain("Microsoft Azure");
  expect(h.list).toHaveBeenCalledOnce();
});

it("returns from Add account to the provider list, including direct form links", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("aws-compute")] });
  h.search.set("provider", "aws");
  const arn = "arn:aws:iam::123456789012:role/production";
  await render({
    name: "Production",
    provider: "aws-compute",
    selector: null,
    publicFields: { roleArn: arn },
  });
  expect(host.textContent).toContain("123456789012");
  expect(host.textContent).not.toContain(arn);
  const listHref = "/settings?tab=connections&provider=aws";
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[title^="Manage connection"]')!.click(),
  );
  expect(host.textContent).toContain(arn);
  expect(host.querySelector("details[open] > summary")?.textContent).toContain("Account permissions");
  expect(host.querySelector("pre")).toBeNull();
  expect(host.textContent).not.toContain(baseDictionary.servers.compute.setup.manualPolicy);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
  await act(async () => button("Add account").click());
  expect(location.search).toContain("view=add");
  expect(host.querySelector("a")?.getAttribute("href")).toBe(listHref);
  expect(host.textContent).not.toContain("Production");
  await act(async () => button("Cancel").click());
  expect(h.back).toHaveBeenCalledOnce();
  window.history.replaceState(null, "", listHref + "&view=add");
  await act(async () => button("Save").click());
  expect(h.replace).toHaveBeenCalledWith(listHref, { scroll: false });
});

it("keeps saved grants read-only and shows role repair only for the account that needs it", async () => {
  h.providers.mockResolvedValue({
    data: [
      {
        ...getCredentialProvider("aws-compute"),
        awsTrust: { externalId: "openship-" + "a".repeat(64) },
      },
    ],
  });
  h.search = new URLSearchParams({ provider: "aws", account: "prod", from: "providers" });
  const rows = ["dev", "prod"].map((id) => ({
    id,
    provider: "aws-compute",
    name: id,
    status: "active",
    publicFields: { roleArn: "arn:aws:iam::123456789012:role/" + id, administratorAccess: "on" },
    selector: null,
  }));
  h.list.mockResolvedValue({ data: rows });
  await act(async () => root.render(<Connections />));
  const copy = baseDictionary.servers.compute.setup;
  expect(host.querySelector("details[open] > summary")?.textContent).toContain(
    copy.awsAdministrator,
  );
  expect(host.querySelector("pre")).toBeNull();
  expect(host.textContent).not.toContain(copy.manualPolicy);
  expect(host.textContent).not.toContain(copy.openShell);
  h.search.set("view", "repair");
  await act(async () => root.render(<Connections />));
  const guide = () => host.querySelector(`section[aria-label="${copy.repairPermissions}"]`);
  const command = guide()?.querySelector('pre[aria-label="Bash"]')?.textContent;
  expect(command).toContain("expected='arn:aws:iam::123456789012:role/prod'");
  expect(command).not.toContain("role/dev");
  expect(command).not.toContain("create-access-key");
  expect(host.querySelector("details[open] pre")).toBeNull();
  expect(h.verify).not.toHaveBeenCalled();

  const verify = () =>
    host.querySelector<HTMLButtonElement>('button[title="Re-check with the provider"]')!.click();
  h.verify.mockRejectedValueOnce(new Error("Permission still missing"));
  await act(async () => verify());
  expect(guide()).not.toBeNull();
  expect(h.replace).not.toHaveBeenCalled();
  h.verify.mockResolvedValueOnce({ data: { status: "active" } });
  await act(async () => verify());
  expect(h.verify).toHaveBeenLastCalledWith("prod");
  expect(h.replace).toHaveBeenCalledWith(
    "/settings?tab=connections&provider=aws&from=providers&account=prod",
    { scroll: false },
  );
  h.search.delete("view");
  await act(async () => root.render(<Connections />));
  expect(guide()).toBeNull();
  expect(host.querySelector("details[open] > summary")?.textContent).toContain(
    copy.awsAdministrator,
  );
});

it("returns to import on cancel or save and requests Cloudflare Workers access", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("cloudflare")] });
  h.search = new URLSearchParams({ provider: "cloudflare", view: "add", from: "migration" });
  await render();
  const href = "/library/migrate?from=cloudflare";
  expect(host.querySelector("a")?.getAttribute("href")).toBe(href);
  const form = host.querySelector('form[aria-label="cloudflare"]')!;
  expect(form.getAttribute("data-service")).toBe("workers");
  const [cancel, save] = form.querySelectorAll("button");
  await act(async () => cancel.click());
  expect(h.replace).toHaveBeenLastCalledWith(href, { scroll: false });
  await act(async () => save.click());
  expect(h.replace).toHaveBeenLastCalledWith(href + "&connectionId=account%2Fnew");
});

it("opens the requested import account for editing only in Settings", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("cloudflare")] });
  h.search = new URLSearchParams({ provider: "cloudflare", account: "saved", from: "migration" });
  await render({ provider: "cloudflare", id: "saved" });
  const form = host.querySelector('form[aria-label="cloudflare"]')!;
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/library/migrate?from=cloudflare&connectionId=saved");
  await act(async () => form.querySelectorAll("button")[1].click());
  expect(h.replace).toHaveBeenCalledWith("/library/migrate?from=cloudflare&connectionId=account%2Fnew");
});

it("returns to the provider workspace after saving or cancelling a connection opened there", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("aws-compute")] });
  h.search = new URLSearchParams({ provider: "aws", view: "add", from: "providers" });
  await render();
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/providers/aws");
  const form = host.querySelector('form[aria-label="aws-compute"]')!;
  for (const action of form.querySelectorAll("button")) {
    await act(async () => action.click());
    expect(h.replace).toHaveBeenLastCalledWith("/providers/aws", { scroll: false });
  }
});

it("keeps registry, migration and secret-store integrations discoverable with an empty workspace", async () => {
  h.providers.mockResolvedValue({ data: CREDENTIAL_PROVIDERS });
  h.list.mockResolvedValue({ data: [] });
  await act(async () => root.render(<Connections />));
  const section = host.querySelector('section[aria-label="Other connections"]')!;
  expect(host.querySelector('a[href="#other-connections"]')?.getAttribute("href")).toBe(
    `#${section.id}`,
  );
  for (const id of ["docker-registry", "railway", "vercel", "openbao", "infisical"]) {
    const card = section.querySelector(`li a[href$="provider=${id}"]`);
    expect(card?.textContent).toContain("Not connected");
    expect(card?.querySelector('[aria-hidden="true"].rounded-full.border-2')).not.toBeNull();
  }
  h.search.set("provider", "docker-registry");
  await act(async () => root.render(<Connections />));
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector('form[aria-label="docker-registry"]')).not.toBeNull();
});

it("lists server providers from Add Server and keeps DNS and SSH on a single DigitalOcean card", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("digitalocean"), getCredentialProvider("gcp-compute")] });
  await render();
  const cloud = host.querySelector('section[aria-label="Cloud"]')!;
  for (const id of ["hetzner-cloud", "gcp", "ovh", "digitalocean"])
    expect(cloud.querySelectorAll(`li a[href$="provider=${id}"]`)).toHaveLength(1);
  const hetzner = cloud.querySelector('a[href$="provider=hetzner-cloud"]')!;
  expect(hetzner.textContent).toContain("SSH Connection");
  expect(hetzner.textContent).not.toContain("Not connected");

  for (const id of ["hetzner-cloud", "digitalocean"]) {
    h.search.set("provider", id);
    await act(async () => root.render(<Connections />));
    expect(
      host.querySelector(
        `a[href="/servers/new?provider=${id}&from=integrations#server-connection"]`,
      ),
    ).not.toBeNull();
  }
  await act(async () =>
    Array.from(host.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Add account"))!
      .click(),
  );
  expect(host.querySelector('form[aria-label="digitalocean"]')).not.toBeNull();
});

it("opens one Cloudflare account form and preserves each connection’s enabled services", async () => {
  h.providers.mockResolvedValue({
    data: ["cloudflare", "azure-compute"].map(getCredentialProvider),
  });
  const base = { publicFields: {}, status: "active", lastVerifiedAt: "2026-10-17T10:00:00Z" };
  h.list.mockResolvedValue({
    data: [
      {
        ...base,
        id: "dns",
        provider: "cloudflare",
        name: "Zone token",
        publicFields: { email: "zones@example.org" },
        status: "invalid",
        lastError: "Token expired",
      },
      { ...base, id: "workers", provider: "cloudflare", name: "Publisher", publicFields: { manageWorkers: "on", manageDns: "off" } },
    ],
  });
  await act(async () => root.render(<Connections />));
  const cards = host.querySelectorAll('a[href$="provider=cloudflare"]');
  expect(cards).toHaveLength(1);
  expect(cards[0].textContent).toContain("Needs attention");
  expect(cards[0].querySelector(".border-danger-solid")).not.toBeNull();
  expect(cards[0].textContent).toContain("2");
  expect(cards[0].textContent).not.toContain("zones@example.org");

  h.search.set("provider", "cloudflare");
  await act(async () => root.render(<Connections />));
  expect(host.textContent).toContain("Zone token");
  expect(host.textContent).toContain("zones@example.org");
  expect(host.textContent).toContain("Publisher");
  expect(host.querySelectorAll('a[href^="/providers/"]')).toHaveLength(1);
  expect(host.querySelector('a[href^="/providers/"]')?.getAttribute("href")).toBe(
    "/providers/cloudflare?account=workers",
  );
  const click = async (text: string) => {
    const button = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.startsWith(text),
    )!;
    await act(async () => button.click());
  };
  await click("Add account");
  expect(host.querySelector('form[aria-label="cloudflare"]')).not.toBeNull();
  h.search.delete("view");
  h.search.set("provider", "azure");
  await act(async () => root.render(<Connections />));
  expect(host.querySelector("form")).toBeNull();
  expect(host.textContent).not.toContain("Zone token");
  await click("Add account");
  expect(host.querySelector('form[aria-label="azure-compute"]')).not.toBeNull();
});

it("builds cards from the controller catalog, including new providers and older schemas", async () => {
  const azure = { ...getCredentialProvider("azure-compute")!, integration: undefined };
  const newer = {
    ...getCredentialProvider("docker-registry")!,
    id: "example-access",
    integration: { id: "example-cloud", label: "Example Cloud", section: "cloud" },
  };
  h.providers.mockResolvedValue({ data: [azure, newer] });
  await render();
  const cloud = host.querySelector('section[aria-label="Cloud"]')!;
  expect(cloud.querySelector('a[href$="provider=azure"]')).not.toBeNull();
  expect(cloud.querySelector('a[href$="provider=example-cloud"]')?.textContent).toContain(
    "Example Cloud",
  );
  h.search.set("provider", "example-cloud");
  await act(async () => root.render(<Connections />));
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector('form[aria-label="example-access"]')).not.toBeNull();
});

it("only offers available access types and handles unavailable links", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("cloudflare")] });
  h.search.set("provider", "cloudflare");
  await render();
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector('form[aria-label="cloudflare"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Cloudflare Workers");
  h.search.delete("view");
  h.search.set("provider", "azure");
  await act(async () => root.render(<Connections />));
  expect(host.querySelector('[role="status"]')?.textContent).toContain("unavailable");
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/settings?tab=connections");
});

it("refreshes the provider and catalog after verification and removal", async () => {
  const record = {
    id: "registry-a",
    provider: "docker-registry",
    name: "Production GHCR",
    publicFields: {},
    status: "active",
    lastVerifiedAt: null,
  };
  h.search.set("provider", "docker-registry");
  await render({ lastVerifiedAt: null });
  h.verify.mockResolvedValue({ data: { ...record, status: "invalid" } });
  h.list.mockResolvedValue({
    data: [{ ...record, status: "invalid", lastError: "Token expired" }],
  });
  const openMenu = () =>
    act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="More · Production GHCR"]')!.click(),
    );
  const click = (label: string, scope: ParentNode = host) =>
    act(async () =>
      [...scope.querySelectorAll("button")].find((b) => b.textContent === label)!.click(),
    );
  await openMenu();
  await click(baseDictionary.settings.credentials.verify);
  expect(h.verify).toHaveBeenCalledWith("registry-a");
  expect(host.textContent).toContain("Token expired");
  h.search.delete("provider");
  await act(async () => root.render(<Connections />));
  expect(host.querySelector('a[href$="provider=docker-registry"]')?.textContent).toContain(
    "Needs attention",
  );
  h.search.set("provider", "docker-registry");
  await act(async () => root.render(<Connections />));
  const dialog = () => document.querySelector('[role="alertdialog"]')!;
  const disconnect = baseDictionary.settings.common.disconnect;
  await openMenu();
  await click(disconnect);
  expect(dialog().textContent).toContain(record.name);
  expect(h.remove).not.toHaveBeenCalled();
  await click("Cancel", dialog());
  expect(dialog()).toBeNull();
  expect(h.remove).not.toHaveBeenCalled();
  await openMenu();
  await click(disconnect);
  h.remove.mockRejectedValueOnce(new Error("Disconnect the linked destination first."));
  await click(disconnect, dialog());
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("linked destination");
  let finish!: (value: { success: boolean }) => void;
  h.remove.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await click(disconnect, dialog());
  expect(dialog().querySelector<HTMLButtonElement>("button:disabled")).not.toBeNull();
  await click(disconnect, dialog());
  expect(h.remove.mock.calls).toEqual([["registry-a"], ["registry-a"]]);
  h.list.mockResolvedValue({ data: [] });
  await act(async () => finish({ success: true }));
  expect(dialog()).toBeNull();
  expect(host.textContent).toContain("None added yet");
  h.search.delete("provider");
  await act(async () => root.render(<Connections />));
  expect(host.querySelector('a[href$="provider=docker-registry"]')?.textContent).toContain(
    "Not connected",
  );
});

it("forwards an existing credential bookmark to the provider page", async () => {
  window.history.replaceState(null, "", "/settings?tab=connections#docker-registry");
  try {
    await render();
    expect(h.replace).toHaveBeenCalledWith("/settings?tab=connections&provider=docker-registry", {
      scroll: false,
    });
  } finally {
    window.history.replaceState(null, "", "/");
  }
});

it("shows a dated verification result instead of claiming the connection is currently working", async () => {
  h.search.set("provider", "docker-registry");
  await render();
  expect(host.textContent).toContain("Last check passed");
  expect(host.textContent).toContain("Last verified:");
  expect(host.textContent).toContain("2026");
  expect(host.textContent).not.toContain("Working");
});

it("does not claim an unverified saved connection passed a check", async () => {
  h.search.set("provider", "docker-registry");
  await render({ lastVerifiedAt: null });
  expect(host.textContent).toContain("Saved");
  expect(host.textContent).not.toContain("Last check passed");
  expect(host.textContent).not.toContain("Last verified:");
});

it("a current login rejection takes precedence over an earlier successful check", async () => {
  h.search.set("provider", "docker-registry");
  await render({ status: "invalid", lastError: "ghcr.io rejected these credentials." });
  expect(host.textContent).toContain("Needs attention");
  expect(host.textContent).toContain("ghcr.io rejected these credentials.");
  expect(host.textContent).not.toContain("Last check passed");
});

it("keeps general connections separate and opens the shared credential form in GitLab settings", async () => {
  await render();
  expect(host.querySelector('a[href$="provider=docker-registry"]')).not.toBeNull();
  expect(host.querySelector("#gitlab")).toBeNull();

  h.search.set("provider", "gitlab");
  await act(async () => root.render(<GitProviderSettings />));
  expect(host.querySelector("#docker-registry")).toBeNull();
  const buttons = () => Array.from(host.querySelectorAll("button"));
  expect(
    buttons()
      .find((b) => b.textContent === "GitLab")
      ?.getAttribute("aria-selected"),
  ).toBe("true");
  await act(async () =>
    buttons()
      .find((b) => b.textContent === "Connect GitLab")!
      .click(),
  );
  expect(host.querySelector('form[aria-label="gitlab"]')).not.toBeNull();
  await act(async () =>
    buttons()
      .find((b) => b.textContent === "GitHub")!
      .click(),
  );
  expect(h.replace).toHaveBeenCalledWith("/settings?tab=git", { scroll: false });
});

it("opens existing GitHub controls at the original Git URL and links directly to GitLab", async () => {
  await act(async () => root.render(<GitProviderSettings />));
  expect(host.textContent).toContain("GitHub App sources");
  expect(host.textContent).toContain("Clone credentials");
  expect(h.providers).not.toHaveBeenCalled();
  const gitlab = Array.from(host.querySelectorAll("button")).find(
    (b) => b.textContent === "GitLab",
  )!;
  await act(async () => gitlab.click());
  expect(h.replace).toHaveBeenCalledWith("/settings?tab=git&provider=gitlab", { scroll: false });
});

it("groups Gitea connections and the existing GitHub App editor under Self-hosted", async () => {
  h.providers.mockResolvedValue({ data: [getCredentialProvider("gitea"), getCredentialProvider("gitlab")] });
  h.list.mockResolvedValue({ data: [] });
  h.search.set("provider", "gitea");
  h.search.set("view", "apps");
  await act(async () => root.render(<GitProviderSettings />));
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Self-hosted");
  const panel = host.querySelector('[role="tabpanel"]')!;
  expect(panel.textContent).toContain("GitHub App sources");
  expect(panel.textContent).not.toContain("GitLab");
  const connect = [...panel.querySelectorAll("button")].find(b => b.textContent === "Connect Gitea")!;
  await act(async () => connect.click());
  expect(panel.querySelector('form[aria-label="gitea"]')).not.toBeNull();
});

it("keeps a GitLab verification failure visible while its management controls are collapsed", async () => {
  await render({
    provider: "gitlab",
    name: "Team bot",
    status: "invalid",
    selector: null,
    publicFields: { authorization: "host-cli", username: "team-bot" },
    lastError: "Sign in again",
  });
  h.search.set("provider", "gitlab");
  await act(async () => root.render(<GitProviderSettings />));
  const panel = host.querySelector('[role="tabpanel"]')!;
  expect(panel.textContent).toContain("Team bot");
  expect(panel.textContent).toContain("@team-bot · CLI");
  expect(panel.textContent).toContain("Sign in again");
  expect(panel.querySelector('button[aria-label="More · Team bot"]')).toBeNull();
  const toggle = panel.querySelector<HTMLButtonElement>(
    'button[title="Manage connection · Team bot"]',
  )!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(panel.querySelector('button[aria-label="More · Team bot"]')).not.toBeNull();
  await act(async () =>
    panel.querySelector<HTMLButtonElement>('button[aria-label="Add connection"]')!.click(),
  );
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(panel.querySelector('form[aria-label="gitlab"]')).not.toBeNull();
});
