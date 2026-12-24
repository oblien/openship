// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLOUD_ACCOUNTS, getCredentialProvider } from "@repo/core";
import { I18nProvider } from "@/components/i18n-provider";
import { baseDictionary } from "@/i18n";
import type { BackupDestinationSummary } from "@/lib/api";
import { CreateDestinationModal } from "./CreateDestinationModal";

const api = vi.hoisted(() => ({
  providers: vi.fn(), list: vi.fn(), create: vi.fn(), update: vi.fn(),
  preflightDraft: vi.fn(), close: vi.fn(), saved: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ backupDestinationsApi: api, getApiErrorMessage: (error: Error) => error.message }));
vi.mock("@/lib/api/credentials", () => ({ credentialsApi: api }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ selfHosted: true }) }));
vi.mock("@/components/shared/ServerSelector", () => ({ default: () => null }));
vi.mock("@/components/credentials/CredentialForm", () => ({
  CredentialForm: ({ cloudflareService, existing, onSaved }: {
    cloudflareService: string;
    existing?: { id: string };
    onSaved(account: { id: string }): void;
  }) => (
    <button data-existing={existing?.id} onClick={() => onSaved({ id: existing?.id ?? "cf" })}>{cloudflareService}</button>
  ),
}));

const t = baseDictionary;
const m = t.misc.backups;
const aws = { id: "prod", name: "Production", status: "active", provider: "aws-compute", publicFields: { defaultRegion: "us-west-2" } };
const cf = { id: "cf", name: "Media", status: "active", provider: "cloudflare", publicFields: { accountId: "a".repeat(32) } };
const destination = {
  id: "existing", name: "Archive", kind: "s3_compatible", bucket: "private-bucket",
  managed: { provider: "aws", credentialId: aws.id }, region: "us-west-2", isDefault: true,
} as BackupDestinationSummary;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.providers.mockResolvedValue({ data: [getCredentialProvider("aws-compute"), getCredentialProvider("cloudflare")] });
  api.list.mockResolvedValue({ data: [aws, cf] });
  api.create.mockResolvedValue({ data: destination });
  api.update.mockResolvedValue({ data: destination });
  api.preflightDraft.mockResolvedValue({ data: { ok: true } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function open(props: Partial<ComponentProps<typeof CreateDestinationModal>> = {}) {
  await act(async () => root.render(
    <I18nProvider>
      <CreateDestinationModal isOpen onClose={api.close} onSaved={api.saved} {...props} />
    </I18nProvider>,
  ));
}
function button(label: string) {
  const control = [...document.querySelectorAll("button")].find((node) =>
    node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
  );
  expect(control, label).toBeDefined();
  return control!;
}
const click = (label: string) => act(async () => button(label).click());
function field(label: string) {
  return [...document.querySelectorAll("label")].find((item) => item.textContent?.trim() === label)!.querySelector("input")!;
}
async function edit(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("uses the AWS account region and submits one managed request even on a double click", async () => {
  await open();
  expect(api.create).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(m.fieldAccessKeyId);
  const save = button(m.createManaged);
  await act(async () => { save.click(); save.click(); });
  expect(api.create).toHaveBeenCalledExactlyOnceWith({
    name: `${CLOUD_ACCOUNTS.aws.backup} · Production`, kind: "s3_compatible", managed: destination.managed,
    region: "us-west-2", isDefault: false,
  });
  expect(api.preflightDraft).not.toHaveBeenCalled();
  expect(api.saved).toHaveBeenCalledExactlyOnceWith(destination);
});

async function chooseRegion(region: string) {
  await click(m.fieldRegion);
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
    (item) => item.textContent?.includes(region),
  );
  await act(async () => option!.click());
}

it("reviews the selected region and updates an estimate without changing the creation request", async () => {
  await open();
  const total = () => document.querySelector(`output[aria-label="${t.servers.compute.pricing.title}"]`)!;
  const review = total().closest("details")!;
  expect(review.open).toBe(false);
  expect(total().textContent).toBe("$0.85");
  expect(review.querySelector("a")?.href).toBe("https://aws.amazon.com/s3/pricing/");
  await act(async () => { review.open = true; });
  const retained = [...review.querySelectorAll("label")].find((label) => label.textContent === m.estimateRetained)!;
  const slider = document.getElementById(retained.htmlFor) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "14");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(total().textContent).toBe("$1.66");
  await chooseRegion("sa-east-1");
  expect(total().textContent).toBe("$2.90");
  expect(review.textContent).toContain("70 GB");
  expect(api.create).not.toHaveBeenCalled();
  await click(m.createManaged);
  expect(api.create).toHaveBeenCalledExactlyOnceWith({
    kind: "s3_compatible", name: `${CLOUD_ACCOUNTS.aws.backup} · Production`,
    managed: destination.managed, region: "sa-east-1", isDefault: false,
  });
});

it("updates manual storage estimates for the selected provider without pricing custom endpoints as S3", async () => {
  await open();
  await click(m.kindS3);
  expect(document.querySelector("details")?.textContent).toContain("us-east-1");
  await click(m.providerR2);
  const review = document.querySelector("details")!;
  expect(review.querySelector("a")?.href).toBe("https://developers.cloudflare.com/r2/pricing/");
  const total = review.querySelector("output")!;
  const before = total.textContent;
  await act(async () => {
    review.open = true;
    review.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  });
  expect(total.textContent).not.toBe(before);
  await click(m.providerMinio);
  expect(document.querySelector("details")).toBeNull();
  expect(api.create).not.toHaveBeenCalled();
});

it("suggests a distinct name for the next region and keeps a user's name across region changes", async () => {
  const name = `${CLOUD_ACCOUNTS.aws.backup} · Production`;
  await open({ destinations: [{ ...destination, name }] });
  expect(document.body.textContent).not.toContain(m.createManaged);
  expect(document.querySelector("a")?.getAttribute("href")).toBe("/backups/existing");
  await chooseRegion("eu-west-2");
  expect(field(m.fieldName).value).toBe(`${name} · eu-west-2`);
  await edit(m.fieldName, "Billing backups");
  await chooseRegion("us-west-2");
  expect(document.body.textContent).not.toContain(m.createManaged);
  await chooseRegion("us-east-1");
  expect(field(m.fieldName).value).toBe("Billing backups");
  await click(m.createManaged);
  expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ name: "Billing backups", region: "us-east-1" }));
});

it("selects the existing destination for a policy without another bucket or write", async () => {
  await open({ destinations: [destination], useExisting: true });
  await click(m.useExisting);
  expect(api.saved).toHaveBeenCalledExactlyOnceWith(destination);
  expect(api.create).not.toHaveBeenCalled();
});

it("preselects the handed-off R2 account without sending region, keys or other S3 fields", async () => {
  const managed = { provider: "cloudflare" as const, credentialId: "cf" };
  api.list.mockResolvedValue({ data: [aws, { ...cf, id: "other", name: "Other" }, cf] });
  await open({ initialManaged: managed });
  expect(api.create).not.toHaveBeenCalled();
  expect(field(m.fieldName).value).toContain(cf.name);
  expect(document.body.textContent).not.toContain(m.fieldRegion);
  await edit(m.fieldName, "Archive");
  await act(async () => document.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  await click(m.createManaged);
  expect(api.create).toHaveBeenCalledExactlyOnceWith({ kind: "s3_compatible", name: "Archive", managed, isDefault: true });
  expect(api.preflightDraft).not.toHaveBeenCalled();
});

it("never falls back to another account for an invalid provider handoff", async () => {
  await open({ initialManaged: { provider: "cloudflare", credentialId: aws.id } });
  expect(document.body.textContent).toContain(t.servers.accountInventory.unavailable);
  expect(document.body.textContent).not.toContain(m.createManaged);
  expect(api.create).not.toHaveBeenCalled();
});

it("hands missing access to the shared connection form on demand and selects the returned account", async () => {
  api.list.mockResolvedValueOnce({
    data: [
      { ...cf, publicFields: { ...cf.publicFields, authorization: "oauth" } },
      { ...cf, id: "invalid", status: "invalid" },
    ],
  });
  await open({ initialManaged: { provider: "cloudflare", credentialId: "cf" } });
  expect(document.body.textContent).not.toContain(m.createManaged);
  await click(t.settings.credentials.connect);
  await click("backups");
  expect(api.create).not.toHaveBeenCalled();
  expect(field(m.fieldName).value).toContain(cf.name);
  await click(m.createManaged);
  expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ managed: { provider: "cloudflare", credentialId: "cf" } }));
});

it("keeps the managed bucket and account immutable on edit", async () => {
  await open({ destination });
  expect(api.list).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(destination.bucket);
  expect(document.querySelectorAll("input")).toHaveLength(1);
  await edit(m.fieldName, "Updated");
  await act(async () => document.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  await click(m.saveChanges);
  expect(api.update).toHaveBeenCalledExactlyOnceWith(destination.id, { name: "Updated", isDefault: false });
  expect(api.preflightDraft).not.toHaveBeenCalled();
});

it("preserves the manual bucket setup and its independent draft test", async () => {
  await open();
  await click(m.kindS3);
  await edit(m.fieldName, "Existing bucket");
  await edit(m.fieldBucket, "already-there");
  await edit(m.fieldAccessKeyId, "manual-key");
  await edit(m.fieldSecretAccessKey, "manual-secret");
  await click(m.testConnection);
  await click(m.saveDestination);
  const expected = {
    kind: "s3_compatible", name: "Existing bucket", bucket: "already-there", accessKeyId: "manual-key",
    secretAccessKey: "manual-secret", endpoint: null, region: "us-east-1", pathPrefix: null,
  };
  expect(api.preflightDraft).toHaveBeenCalledWith({ ...expected, id: undefined });
  expect(api.create).toHaveBeenCalledExactlyOnceWith(expected);
});

it("keeps manual options available on connection lookup failure and allows a retry", async () => {
  api.list.mockRejectedValueOnce(new Error("Could not load accounts"));
  await open();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not load accounts");
  expect(button(m.kindS3).disabled).toBe(false);
  expect(api.create).not.toHaveBeenCalled();
  await click(t.chrome.apiDown.retry);
  expect(button(m.createManaged).disabled).toBe(false);
});

it("retains the form after provisioning fails and lets the user retry", async () => {
  api.create.mockRejectedValueOnce(new Error("Cannot create a bucket"));
  await open();
  await edit(m.fieldName, "Archive");
  await click(m.createManaged);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Cannot create a bucket");
  expect(field(m.fieldName).value).toBe("Archive");
  expect(api.saved).not.toHaveBeenCalled();
  await click(m.createManaged);
  expect(api.saved).toHaveBeenCalledExactlyOnceWith(destination);
});

it("offers eligible Cloudflare tokens first and completes the selected DNS token only on request", async () => {
  const token = { ...cf, name: "Existing DNS", publicFields: { manageDns: "on" } };
  api.list.mockResolvedValueOnce({ data: [
    token,
    { ...cf, name: "Worker account", id: "worker" },
    { ...token, name: "Second token", id: "second" },
    { ...cf, name: "Browser grant", id: "oauth", publicFields: { authorization: "oauth" } },
    { ...cf, name: "Inactive", id: "invalid", status: "invalid" },
  ] });
  await open();
  expect(field(m.fieldName).value).toContain("Worker account");
  await click(t.servers.compute.account);
  const options = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  expect(options.map((option) => option.textContent)).toEqual([
    "Worker account",
    expect.stringContaining("Existing DNS"),
    expect.stringContaining("Second token"),
  ]);
  await act(async () => options[1]!.click());
  expect(document.body.textContent).toContain(m.r2SetupHint);
  expect(document.querySelector("[data-existing]")).toBeNull();
  expect(document.body.textContent).not.toContain(m.createManaged);
  await click(m.r2Setup);
  expect(button("backups").dataset.existing).toBe(token.id);
  expect(api.create).not.toHaveBeenCalled();
  await click("backups");
  expect(field(m.fieldName).value).toContain(cf.name);
  expect(api.create).not.toHaveBeenCalled();
  await click(m.createManaged);
  expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
    managed: { provider: "cloudflare", credentialId: token.id },
  }));
});

it("honors a DNS token handoff and still lets the user add another account", async () => {
  const token = { ...cf, name: "DNS only", id: "dns", publicFields: { accountId: "incomplete" } };
  api.list.mockResolvedValueOnce({ data: [aws, cf, token] });
  await open({ initialManaged: { provider: "cloudflare", credentialId: token.id } });
  expect(document.body.textContent).toContain(m.r2SetupHint);
  expect(button(t.servers.compute.account).textContent).toContain(token.name);
  await click(t.servers.compute.account);
  await click(t.settings.credentials.addAccount);
  expect(button("backups").dataset.existing).toBeUndefined();
  expect(api.create).not.toHaveBeenCalled();
});
