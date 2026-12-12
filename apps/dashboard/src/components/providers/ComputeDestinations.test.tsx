// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCredentialProvider, type ComputeProvider } from "@repo/core";
import type { ComputeDestinationSummary } from "@repo/contracts";
import { I18nProvider } from "@/components/i18n-provider";
import { CredentialForm } from "@/components/credentials/CredentialForm";
import type { Credential } from "@/lib/api/credentials";
import { baseDictionary } from "@/i18n";
import { ComputeDestinations } from "./ComputeDestinations";

const h = vi.hoisted(() => ({
  change: vi.fn(),
  save: vi.fn(),
  update: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  principalArn: undefined as string | undefined,
  rows: [] as ComputeDestinationSummary[],
  connections: [] as Credential[],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: h.push, replace: h.replace }) }));
vi.mock("@/hooks/use-scoped-resource", async (original) => ({
  ...(await original<typeof import("@/hooks/use-scoped-resource")>()),
  useResourceScope: () => "test:org",
  useScopedResource: () => ({ data: h.rows, refresh: h.refresh }),
}));
vi.mock("@/hooks/use-workspace-connections", () => ({
  useWorkspaceConnections: () => ({
    data: {
      credentials: h.connections,
      providers: [
        {
          ...getCredentialProvider("aws-compute"),
          awsTrust: {
            externalId: "openship-" + "a".repeat(64),
            principalArn: h.principalArn,
          },
        },
        getCredentialProvider("azure-compute"),
        getCredentialProvider("gcp-compute"),
        getCredentialProvider("cloudflare"),
      ],
    },
    refresh: h.refresh,
  }),
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/lib/api/credentials", () => ({ credentialsApi: { create: h.save, update: h.update } }));
vi.mock("@/lib/api/compute-destinations", () => ({
  listComputeDestinations: vi.fn(),
  changeComputeDestination: h.change,
}));

const copy = baseDictionary.servers.compute;
const worker: ComputeDestinationSummary = {
  id: "worker-1",
  name: "Marketing",
  provider: "cloudflare",
  credentialId: "account-1",
  region: "global",
  size: "worker",
  diskGiB: 30,
  ports: [],
  revision: 2,
  canPublish: true,
  url: null,
  domains: [],
  state: "failed",
  serverId: null,
  error: "Review the Worker module and publish again.",
};
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
const render = (initialProvider: ComputeProvider, initialResource?: string) =>
  act(async () =>
    root.render(
      <I18nProvider>
        <ComputeDestinations initialProvider={initialProvider} initialResource={initialResource} />
      </I18nProvider>,
    ),
  );
function button(label: string) {
  const result = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label));
  expect(result, label).toBeDefined();
  return result!;
}
async function enterShellOutput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function connectionName() {
  return host.querySelector<HTMLInputElement>('input[id$="-name"]')!;
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  h.principalArn = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  h.rows = [worker];
  h.connections = [];
  h.change.mockResolvedValue(worker);
  await render("cloudflare", worker.id);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens the linked provider even when destinations already exist", async () => {
  expect(host.querySelector("header a")?.getAttribute("href")).toBe("/providers/cloudflare");
  await render("cloudflare");
  expect(host.querySelector("header a")?.getAttribute("href")).toBe("/providers/cloudflare");
  expect(host.querySelector("h2")?.textContent).toBe("Cloudflare Workers");
  expect(connectionName().value).toBe("");
  expect(connectionName().required).toBe(true);
  expect(host.querySelector('input[type="radio"][value="aws"]')).toBeNull();
  await act(async () => button(baseDictionary.servers.networks.cancel).click());
  expect(h.push).toHaveBeenCalledWith("/providers/cloudflare");
  expect(h.change).not.toHaveBeenCalled();
});

it("enables Workers on a saved DNS connection without asking for its token again", async () => {
  const dnsConnection: Credential = {
    id: "shared-cloudflare",
    provider: "cloudflare",
    providerLabel: "Cloudflare",
    name: "Production",
    selector: null,
    publicFields: { manageDns: "on" },
    secretsMasked: { apiToken: "••••" },
    status: "active",
    lastVerifiedAt: null,
    lastError: null,
    createdAt: "",
    updatedAt: "",
  };
  h.connections = [dnsConnection];
  h.update.mockResolvedValue({ data: dnsConnection });
  await render("cloudflare");
  expect(connectionName().value).toBe(dnsConnection.name);
  const token = host.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(token.required).toBe(false);
  expect(token.value).toBe("");
  const accountId = "a".repeat(32);
  await enterShellOutput(host.querySelector<HTMLInputElement>('input[id$="-accountId"]')!, accountId);
  await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(h.update).toHaveBeenCalledWith(dnsConnection.id, {
    name: dnsConnection.name,
    selector: null,
    values: { manageWorkers: "on", accountId },
  });
  expect(h.save).not.toHaveBeenCalled();
});

it.each(["aws", "azure", "gcp"] as const)(
  "hands a ready %s VM to ordinary setup after a reload",
  async (provider) => {
    const vm = {
      ...worker,
      provider,
      state: "creating",
      canPublish: false,
      id: "provision-id",
      serverId: null,
    } as const;
    h.rows = [vm];
    await render(provider, vm.id);
    expect(h.replace).not.toHaveBeenCalled();
    h.rows = [{ ...vm, state: "ready", serverId: "server-42" }];
    await render(provider, vm.id);
    expect(h.replace).toHaveBeenCalledWith("/servers/new?setup=server-42");
    expect(h.change).not.toHaveBeenCalled();
  },
);

it("accepts a corrected module after a failed first publication", async () => {
  const file = new File(["export default { fetch() {return new Response('ok')} }"], "index.mjs", {
    type: "text/javascript",
  });
  const input = host.querySelector<HTMLInputElement>('input[accept=".js,.mjs"]')!;
  expect(button(copy.publish).disabled).toBe(true);
  Object.defineProperty(input, "files", { value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await act(async () => button(copy.publish).click());
  expect(h.change).toHaveBeenCalledWith("publishComputeWorker", {
    destinationId: worker.id,
    revision: worker.revision,
    bundle: { module: await file.text(), assets: [] },
  });
  expect(h.refresh).toHaveBeenCalledOnce();
});
it("requires a fresh deletion confirmation after a destination revision changes", async () => {
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Actions"]')!.click());
  await act(async () => button("Delete Worker from Cloudflare").click());
  expect(button("Delete Worker from Cloudflare").disabled).toBe(true);
  const input = document.querySelector<HTMLInputElement>('[role="alertdialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      worker.name,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Delete Worker from Cloudflare").disabled).toBe(false);
  h.rows = [{ ...worker, revision: 3 }];
  await render("cloudflare", worker.id);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Actions"]')!.click());
  await act(async () => button("Delete Worker from Cloudflare").click());
  expect(button("Delete Worker from Cloudflare").disabled).toBe(true);
  expect(h.change).not.toHaveBeenCalled();
});

it.each([
  ["azure", "Azure subscription Owner", '--role Owner --scopes "/subscriptions/$subscription"', '--role Contributor --scopes "$scope"'],
  ["gcp", "Google Cloud project Owner", "--role=roles/owner", "--role=roles/compute.admin"],
] as const)("defaults %s to Owner and copies the selected scope", async (provider, label, owner, limited) => {
  h.rows = [];
  await render(provider);
  const control = host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("code")?.textContent).toContain(owner);
  await act(async () => control.click());
  expect(host.querySelector("code")?.textContent).toContain(limited);
  expect(host.querySelector("code")?.textContent).not.toContain(owner);
});

it("copies the Google command, opens its shell and waits for explicit verification", async () => {
  h.rows = [];
  await render("gcp");
  const displayed = host.querySelector("code")!.textContent;
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    expect(displayed).toContain("--role=roles/owner");
    expect(displayed).toContain("gcloud services enable");
    expect(host.querySelector('button[type="submit"]')).toBeNull();
    await act(async () => button(copy.setup.copyAndOpen).click());
    expect(open).toHaveBeenCalledWith(
      "https://shell.cloud.google.com/",
      "_blank",
      "noopener,noreferrer",
    );
    expect(write).toHaveBeenCalledWith(displayed);
    const paste = host.querySelector<HTMLInputElement>('[role="tabpanel"] input')!;
    expect(document.activeElement).toBe(paste);
    expect(host.textContent).toContain(copy.setup.waitForShell);
    expect(host.querySelector("code")).toBeNull();
    await act(async () => button(copy.setup.copyAgain).click());
    expect(write).toHaveBeenCalledTimes(2);
    const project_id = "fixture-project",
      client_email = "openship@fixture-project.iam.gserviceaccount.com";
    const private_key = "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n";
    const key = { type: "service_account", client_email, private_key };
    await enterShellOutput(
      paste,
      JSON.stringify({ ...key, project_id, token_uri: "https://unused.invalid/" }),
    );
    expect(h.save).not.toHaveBeenCalled();
    await enterShellOutput(paste, "{}");
    expect(paste.getAttribute("aria-invalid")).toBe("true");
    expect(button(copy.setup.verify).disabled).toBe(true);
    await enterShellOutput(paste, JSON.stringify({ ...key, project_id }));
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      "Cloud Shell",
    );
    expect(button(copy.setup.verify).disabled).toBe(true);
    await enterShellOutput(connectionName(), "Analytics");
    await act(async () => button(copy.setup.verify).click());
    expect(h.save).toHaveBeenCalledWith({
      provider: "gcp-compute",
      name: "Analytics",
      selector: null,
      values: {
        administratorAccess: "on",
        projectId: project_id,
        serviceAccountKey: JSON.stringify(key),
      },
    });
  } finally {
    write.mockRestore();
    open.mockRestore();
  }
});

it("connects a Google project with its own credential fields and explicit verification", async () => {
  h.rows = [];
  await render("gcp");
  await act(async () => button(copy.setup.manual).click());
  const inputs = [...host.querySelectorAll<HTMLInputElement>("input")];
  const project = inputs.find((input) => input.placeholder === "my-cloud-project")!;
  const key = inputs.find((input) => input.type === "password")!;
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
    copy.setup.manual,
  );
  const json = JSON.stringify({ type: "service_account", private_key: "fixture" });
  await enterShellOutput(project, "my-cloud-project");
  await enterShellOutput(key, json);
  expect(connectionName().value).toBe("");
  expect(connectionName().closest("details")).toBeNull();
  expect(button(copy.setup.verify).disabled).toBe(true);
  await enterShellOutput(connectionName(), "Customer portal");
  expect(h.save).not.toHaveBeenCalled();
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(h.save).toHaveBeenCalledWith({
    provider: "gcp-compute",
    name: "Customer portal",
    selector: null,
    values: { administratorAccess: "on", projectId: "my-cloud-project", serviceAccountKey: json },
  });
});

it("only shows IAM instructions when editing the role's permissions", async () => {
  const fields = {
    roleArn: "arn:aws:iam::123456789012:role/deploy",
    administratorAccess: "on",
    readBilling: "off",
  };
  const descriptor = getCredentialProvider("aws-compute")!;
  await act(async () =>
    root.render(
      <I18nProvider>
        <CredentialForm
          provider={{ ...descriptor, awsTrust: { externalId: "openship-" + "a".repeat(64) } }}
          existing={{
            id: "account-1",
            provider: descriptor.id,
            providerLabel: descriptor.label,
            name: "Production",
            selector: null,
            publicFields: fields,
            secretsMasked: {},
            status: "active",
            lastError: null,
            lastVerifiedAt: null,
            createdAt: "",
            updatedAt: "",
          }}
          onCancel={vi.fn()}
          onSaved={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
  const toggle = async (label: string) =>
    act(async () =>
      host
        .querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`)!
        .click(),
    );
  expect(host.querySelector("pre")).toBeNull();
  expect(host.querySelectorAll('input[type="password"]')).toHaveLength(3);
  await toggle(copy.setup.useControllerIdentity);
  expect(host.querySelectorAll('input[type="password"]')).toHaveLength(0);
  await toggle(copy.setup.useControllerIdentity);
  expect(host.querySelectorAll('input[type="password"]')).toHaveLength(3);
  await toggle("Provider billing");
  expect(host.querySelector("pre")).toBeNull();
  await toggle(copy.setup.awsAdministrator);
  expect(host.querySelector('pre[aria-label="Bash"]')?.textContent).toContain(fields.roleArn);
  await toggle(copy.setup.awsAdministrator);
  expect(host.querySelector("pre")).toBeNull();
  expect(h.save).not.toHaveBeenCalled();
});

it("keeps pasted AWS credentials in Cloud Shell through verification, failure and correction", async () => {
  h.rows = [];
  await render("aws");
  const submit = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const fields = {
    roleArn: "arn:aws:iam::123456789012:role/deploy",
    accessKeyId: "AKIA" + "B".repeat(16),
    secretAccessKey: "s".repeat(40),
  };
  expect(host.querySelector('[role="tabpanel"] input')).toBeNull();
  expect(submit()).toBeNull();
  expect(host.textContent).toContain(copy.setup.runShell);
  const header = host.querySelector("h2")!.closest("header")!;
  expect(host.querySelectorAll('[role="tablist"]')).toHaveLength(1);
  expect(header.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
    "Cloud Shell",
  );
  expect(header.querySelector('[role="tab"][aria-selected="true"]')?.id).toBe(
    host.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby"),
  );
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    const preview = host.querySelector("pre")!;
    const permissions = host.querySelector("details")!;
    const summary = permissions.querySelector("summary")!;
    const [dns, billing] = permissions.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    const admin = host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${copy.setup.awsAdministrator}"]`)!;
    expect(admin.closest("details")).toBeNull();
    expect(admin.getAttribute("aria-checked")).toBe("true");
    expect(preview.textContent).toContain("AdministratorAccess=true");
    await act(async () => admin.click());
    expect(preview.textContent).toContain("AdministratorAccess=false");
    expect(permissions.open).toBe(false);
    expect(summary.textContent).toContain(copy.setup.allServices);
    expect(dns.getAttribute("aria-checked")).toBe("true");
    expect(billing.getAttribute("aria-checked")).toBe("true");
    expect(preview.textContent).toContain("ManageDns=true ReadBilling=true");
    await act(async () => summary.click());
    await act(async () => billing.click());
    await act(async () => dns.click());
    expect(summary.textContent).toContain(copy.services.aws);
    expect(summary.textContent).not.toContain(copy.setup.allServices);
    await act(async () => dns.click());
    await act(async () => summary.click());
    expect(summary.textContent).toContain(copy.services.aws + " · DNS (Route 53)");
    expect(preview.textContent).toContain("ManageDns=true");
    expect(preview.textContent).toContain("ReadBilling=false");
    const displayed = preview.textContent;
    expect(preview.closest("details")).toBeNull();
    expect(preview.querySelector("code span")).toBeTruthy();
    await act(async () => preview.parentElement!.querySelector("button")!.click());
    expect(write).toHaveBeenLastCalledWith(displayed);
    expect(open).not.toHaveBeenCalled();
    const cancel = () =>
      [...document.querySelectorAll("button")].filter(
        (b) => b.textContent === baseDictionary.settings.common.cancel,
      );
    expect(cancel()).toHaveLength(1);
    expect(button(copy.setup.copyAndOpen).parentElement!.contains(cancel()[0])).toBe(true);
    await act(async () => button(copy.setup.copyAndOpen).click());
    expect(write).toHaveBeenLastCalledWith(displayed);
    const shell = host.querySelector<HTMLAnchorElement>('a[href*="cloudshell"]')!;
    expect(open).toHaveBeenCalledWith(shell.href, "_blank", "noopener,noreferrer");
    expect(host.textContent).toContain(copy.setup.waitForShell);
    expect(host.textContent).not.toContain(copy.setup.runShell);
    expect(host.querySelector("details[open]")).toBeNull();
    expect(host.querySelector("code")).toBeNull();
    expect(
      host.querySelector('svg[data-illustration="cloud-shell-output"]')?.textContent,
    ).toContain("roleArn");
    expect(cancel()).toHaveLength(1);
    expect(button(copy.setup.copyAgain).parentElement!.contains(cancel()[0])).toBe(true);
    const field = host.querySelector('[role="tabpanel"] input')!;
    expect(document.activeElement).toBe(field);
    expect(document.getElementById(field.getAttribute("aria-describedby")!)?.textContent).toBe(
      copy.setup.returnJson,
    );
    await act(async () => button(copy.setup.copyAgain).click());
    expect(write).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledTimes(1);
    shell.addEventListener("click", (event) => event.preventDefault(), { once: true });
    shell.focus();
    await act(async () => shell.click());
    window.dispatchEvent(new Event("focus"));
    expect(document.activeElement).toBe(field);
    expect(write).toHaveBeenCalledTimes(3);
  } finally {
    write.mockRestore();
    open.mockRestore();
  }
  const paste = host.querySelector<HTMLInputElement>('[role="tabpanel"] input')!;
  expect(submit().disabled).toBe(true);
  await enterShellOutput(paste, JSON.stringify(fields));
  expect(connectionName().value).toBe("");
  expect(connectionName().required).toBe(true);
  expect(connectionName().closest("details")).toBeNull();
  await enterShellOutput(connectionName(), "  ");
  expect(submit().disabled).toBe(true);
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(h.save).not.toHaveBeenCalled();
  await enterShellOutput(connectionName(), "  Production  ");
  expect(submit().disabled).toBe(false);
  expect(document.activeElement).toBe(paste);
  expect(paste.type).toBe("text");
  expect(paste.value).toBe(JSON.stringify(fields));
  expect(h.save).not.toHaveBeenCalled();
  await enterShellOutput(paste, fields.roleArn);
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(copy.setup.invalid);
  expect(submit().disabled).toBe(true);
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(h.save).not.toHaveBeenCalled();
  await enterShellOutput(paste, "");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(submit().disabled).toBe(true);
  await enterShellOutput(paste, JSON.stringify(fields));
  let deny!: (err: Error) => void;
  h.save.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        deny = reject;
      }),
  );
  await act(async () => submit().click());
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(h.save).toHaveBeenCalledTimes(1);
  expect(h.save).toHaveBeenCalledWith({
    provider: "aws-compute",
    name: "Production",
    selector: null,
    values: { ...fields, administratorAccess: "off", manageDns: "on", readBilling: "off" },
  });
  expect(submit().disabled).toBe(true);
  expect(submit().textContent).toBe(copy.setup.verify);
  expect(submit().closest("form")?.getAttribute("aria-busy")).toBe("true");
  expect(header.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
    "Cloud Shell",
  );
  expect(host.querySelector('[role="tabpanel"] input')).toBe(paste);
  expect(host.textContent).not.toContain(fields.secretAccessKey);
  expect(h.refresh).not.toHaveBeenCalled();
  await act(async () => deny(new Error("AWS denied sts:AssumeRole.")));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("AWS denied");
  expect(host.querySelector('[role="tabpanel"] input')).toBe(paste);
  expect(submit().disabled).toBe(false);
  expect(h.refresh).not.toHaveBeenCalled();
  const replacement = { ...fields, secretAccessKey: "t".repeat(40) };
  await enterShellOutput(paste, JSON.stringify(replacement));
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => button(copy.setup.manual).click());
  expect(connectionName().value).toBe("  Production  ");
  const secret = host.querySelector<HTMLInputElement>('input[id$="-secretAccessKey"]')!;
  expect(secret.type).toBe("password");
  expect(secret.value).toBe(replacement.secretAccessKey);
  expect(secret.closest("details")).toBeNull();
  expect(h.change).not.toHaveBeenCalled();
});

it("requests only the role ARN when the controller has its own AWS role", async () => {
  h.rows = [];
  h.principalArn = "arn:aws:iam::123456789012:role/controller";
  await render("aws");
  expect(host.querySelector('input[id$="-roleArn"]')).toBeNull();
  expect(host.querySelector("code")?.textContent).not.toContain("iam create-access-key");
  await act(async () => button(copy.setup.haveOutput).click());
  const arn = host.querySelector('input[id$="-roleArn"]');
  expect(arn).toBeTruthy();
  expect(document.activeElement).toBe(arn);
  expect(host.querySelector('svg[data-illustration="cloud-shell-output"]')?.textContent).toContain(
    "arn:aws:iam::",
  );
  expect([...host.querySelectorAll('[role="tabpanel"] input')]).toEqual([arn]);
  expect(host.textContent).toContain(copy.setup.returnRole);
  expect(host.textContent).not.toContain(copy.setup.returnJson);
});

it("shows local provider logos and separates an Azure connection from provisioning", async () => {
  h.rows = [];
  await render("aws");
  expect(host.querySelector('img[src="/provider-logos/aws.svg"]')).toBeTruthy();
  expect(host.querySelector("h1")?.textContent).toBe(baseDictionary.servers.setup.addServer);
  expect(host.querySelector("h2")?.textContent).toBe("Amazon Web Services");
  expect(host.querySelector("code")?.textContent).toContain("sts:ExternalId");
  expect(host.textContent).toContain(copy.setup.awsSource);
  const writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Clipboard denied"));
  await act(async () => button(copy.setup.copyAndOpen).click());
  expect(host.querySelector("pre")?.textContent).toContain("aws cloudformation deploy");
  expect(host.textContent).toContain(copy.setup.copyManually);
  const shell = host.querySelector<HTMLAnchorElement>('a[href*="cloudshell"]')!;
  expect(shell.textContent).toContain(copy.setup.openShell);
  shell.addEventListener("click", (event) => event.preventDefault(), { once: true });
  await act(async () => shell.click());
  expect(document.activeElement).toBe(host.querySelector('[role="tabpanel"] input'));
  expect(host.textContent).not.toContain(copy.setup.copyManually);
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("aws cloudformation deploy"));
  writeText.mockRestore();
  const manualTab = host.querySelector<HTMLButtonElement>(
    'header [role="tab"][aria-selected="false"]',
  )!;
  await act(async () => manualTab.click());
  expect(manualTab.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector('[role="tabpanel"]')?.id).toBe(manualTab.getAttribute("aria-controls"));
  expect(host.querySelector("code")).toBeNull();
  expect(host.textContent).not.toContain(copy.setup.awsSource);
  expect(host.querySelector('input[id$="-roleArn"]')).toBeTruthy();
  await render("azure");
  expect(host.querySelector('img[src="/provider-logos/azure.svg"]')).toBeTruthy();
  expect(host.querySelector("h2")?.textContent).toBe("Microsoft Azure");
  expect(host.textContent).toContain(copy.setup.runAzure);
  expect(host.querySelector("details summary")?.textContent).toContain(copy.setup.allServices);
  expect(host.textContent).not.toContain("sts:ExternalId");
  expect(host.querySelector('button[type="submit"]')).toBeNull();
  await act(async () => button(copy.setup.haveOutput).click());
  expect(host.textContent).toContain(copy.setup.waitForShell);
  const fields = {
    tenantId: crypto.randomUUID(),
    subscriptionId: crypto.randomUUID(),
    resourceGroup: "dev-apps",
    clientId: crypto.randomUUID(),
    clientSecret: "fixture-only",
  };
  const paste = host.querySelector<HTMLInputElement>('[role="tabpanel"] input')!;
  await enterShellOutput(paste, JSON.stringify(fields));
  expect(host.querySelector('[role="tabpanel"] input')).toBe(paste);
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Cloud Shell");
  expect(paste.type).toBe("text");
  expect(paste.value).toBe(JSON.stringify(fields));
  expect(h.save).not.toHaveBeenCalled();
  expect(connectionName().value).toBe("");
  await enterShellOutput(connectionName(), "Staging");
  let finish!: () => void;
  h.save.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ data: { id: "saved-account" } });
      }),
  );
  await act(async () => host.querySelector("form")!.requestSubmit());
  expect(host.querySelector('header [role="tab"]')?.closest("fieldset")?.disabled).toBe(true);
  expect(h.refresh).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(h.refresh).toHaveBeenCalledOnce();
  expect(h.save).toHaveBeenCalledWith({
    provider: "azure-compute",
    name: "Staging",
    selector: null,
    values: { ...fields, administratorAccess: "on", manageDns: "on", readBilling: "subscription" },
  });
  expect(h.change).not.toHaveBeenCalled();
});

it.each(["aws", "azure"] as const)(
  "renders the same durable creation steps and provider diagnostics for %s",
  async (provider) => {
    const vm: ComputeDestinationSummary = {
      ...worker,
      id: "machine",
      name: "production",
      provider,
      state: "creating",
      provisionStep: "booting",
      error: null,
      canPublish: false,
      size: "test-size",
      region: "test-region",
      providerConsoleUrl: "https://example.test/events",
    };
    h.rows = [vm];
    await render(provider, vm.id);
    expect(host.querySelector('li[aria-current="step"]')?.textContent).toContain(
      copy.provision.booting,
    );
    expect(host.querySelector("aside")?.textContent).toContain("test-size");
    expect(host.querySelector('a[href="https://example.test/events"]')?.textContent).toContain(
      copy.provision.console,
    );
    h.rows = [
      {
        ...vm,
        provisionStep: "connecting",
        updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      },
    ];
    await render(provider, vm.id);
    expect(host.textContent).toContain(copy.provision.awaitingWorker);
    expect(host.querySelector('li[aria-current="step"]')?.textContent).toContain(
      copy.provision.connecting,
    );
    h.rows = [
      {
        ...vm,
        state: "failed",
        provisionStep: "rolling_back",
        error: "The machine size was unavailable.",
      },
    ];
    await render(provider, vm.id);
    expect(host.textContent).toContain(copy.provision.failed);
    expect(host.querySelector("ol")?.textContent).toContain("The machine size was unavailable.");
    expect(host.querySelector('a[href*="intent=create"]')).toBeTruthy();
    expect(
      host.querySelector('a[href*="intent=create"][href^="/providers/' + provider + '/compute?"]')
        ?.textContent,
    ).toBe(copy.inventory.create);
    expect(
      [...document.querySelectorAll("button")].some(
        (item) => item.textContent === baseDictionary.servers.networks.retry,
      ),
    ).toBe(false);
    h.rows = [{ ...h.rows[0], provisionStep: "cleanup_required" }];
    await render(provider, vm.id);
    expect(host.textContent).toContain(copy.provision.cleanup_required);
    expect(host.querySelector('a[href*="intent=create"]')).toBeNull();
    expect(host.querySelector('a[href="https://example.test/events"]')).toBeTruthy();
    expect(host.querySelector("header a")?.getAttribute("href")).toBe("/providers/" + provider);
    expect(h.change).not.toHaveBeenCalled();
  },
);
