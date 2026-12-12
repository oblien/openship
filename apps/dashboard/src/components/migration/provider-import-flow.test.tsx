// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCredentialProvider } from "@repo/core";
import { I18nProvider } from "@/components/i18n-provider";
import { ProviderControls } from "./ProviderControls";
import { ProviderImportWizard } from "./ProviderImportWizard";

const api = vi.hoisted(() => ({
  controls: vi.fn(),
  change: vi.fn(),
  refresh: vi.fn(),
  providers: vi.fn(),
  list: vi.fn(),
  review: vi.fn(),
  inventory: vi.fn(),
  import: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@/lib/api/credentials", () => ({ credentialsApi: api }));
vi.mock("@/lib/api/provider-import", () => ({ providerImportApi: api }));
vi.mock("@/hooks/useProjectEndpoints", () => ({ invalidateProjectCaches: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: api.push }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

let host: HTMLDivElement;
let root: Root;
const worker = { id: "stable-tag", name: "storefront", status: "Published" };
const source = { connectionId: "cf", provider: "cloudflare", kind: "worker" };
const deployment = {
  ...worker,
  domains: ["shop.example.com"],
  variables: ["STRIPE_KEY"],
  components: [],
  releases: [],
  warnings: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  api.providers.mockResolvedValue({ data: [getCredentialProvider("cloudflare")] });
  api.inventory.mockResolvedValue([worker]);
  api.review.mockResolvedValue({ deployment, proof: "server-proof" });
  api.import.mockResolvedValue({ projectId: "linked" });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
async function render(manageWorkers = "on") {
  api.list.mockResolvedValue({
    data: [
      {
        id: "cf",
        name: "Production",
        provider: "cloudflare",
        status: "active",
        publicFields: { accountId: "a".repeat(32), manageWorkers },
      },
    ],
  });
  await act(async () =>
    root.render(
      <I18nProvider>
        <ProviderImportWizard provider="cloudflare" onBack={() => {}} />
      </I18nProvider>,
    ),
  );
}
async function click(text: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.textContent?.includes(text),
  );
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
}

it("shows a review before linking and sends only the selected resource, name and proof", async () => {
  await render();
  expect(api.inventory).toHaveBeenCalledWith(source);
  await click(worker.name);
  expect(api.review).toHaveBeenCalledWith({ ...source, resourceId: worker.id });
  expect(host.textContent).toContain("STRIPE_KEY");
  expect(host.textContent).toContain("shop.example.com");
  expect(api.import).not.toHaveBeenCalled();
  const input = host.querySelector<HTMLInputElement>("#linked-name")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      " Store ",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Import project");
  expect(api.import).toHaveBeenCalledWith({
    ...source,
    resourceId: worker.id,
    name: "Store",
    proof: "server-proof",
  });
  expect(api.push).toHaveBeenCalledWith("/projects/linked/overview");
});

it("refreshes a changed deployment for review and requires confirmation again", async () => {
  api.import.mockRejectedValueOnce(new Error("Review this update"));
  await render();
  await click(worker.name);
  await click("Import project");
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  api.review.mockResolvedValueOnce({
    deployment: { ...deployment, name: "renamed" },
    proof: "fresh",
  });
  await click("Refresh");
  expect(host.querySelector<HTMLInputElement>("#linked-name")?.value).toBe(worker.name);
  expect(api.import).toHaveBeenCalledTimes(1);
  await click("Import project");
  expect(api.import).toHaveBeenLastCalledWith({
    ...source,
    resourceId: worker.id,
    name: worker.name,
    proof: "fresh",
  });
});

it("offers to edit a DNS-only connection before reading any deployments", async () => {
  await render("off");
  expect(host.textContent).toContain("Edit connection");
  expect(api.inventory).not.toHaveBeenCalled();
});

it("navigates to an existing link instead of creating another project", async () => {
  api.inventory.mockResolvedValue([{ ...worker, projectId: "existing" }]);
  await render();
  await click(worker.name);
  expect(api.push).toHaveBeenCalledWith("/projects/existing/overview");
  expect(api.review).not.toHaveBeenCalled();
  expect(api.import).not.toHaveBeenCalled();
});

async function selectEcs() {
  const cluster = { id: "cluster/shared", name: "Shared", status: "Active" };
  const services = ["shop-web", "shop-worker", "billing"].map((name, index) => ({
    id: "service/" + name,
    name,
    desired: 1,
    running: 1,
    launch: "FARGATE",
    cpu: 256,
    memory: 512,
    containers: [
      {
        name,
        image: "app/" + name,
        ports: ["80/tcp"],
        variables: [],
        storage: false,
        customStartup: false,
      },
    ],
    routes: [],
    dependsOn: [],
    projectId: index === 2 ? "other-project" : undefined,
  }));
  const resources = [
    {
      kind: "rds",
      id: "db",
      name: "shop-db",
      services: ["shop-web", "billing"],
      status: "Available",
    },
  ];
  const view = {
    ...deployment,
    ...cluster,
    domains: [],
    variables: [],
    ecs: { services, resources },
  };
  api.providers.mockResolvedValue({ data: [getCredentialProvider("aws-compute")] });
  api.list.mockResolvedValue({
    data: [
      {
        id: "aws",
        name: "Main",
        provider: "aws-compute",
        status: "active",
        publicFields: { defaultRegion: "us-east-1", administratorAccess: "on" },
      },
    ],
  });
  api.inventory.mockImplementation(({ kind }) => Promise.resolve(kind === "ecs" ? [cluster] : []));
  api.review.mockImplementation(({ ecs }) =>
    Promise.resolve(
      ecs
        ? {
            proof: "signed",
            deployment: {
              ...view,
              ecs: {
                services: services.filter((s) => ecs.services.includes(s.name)),
                resources: ecs.resources.map((r: any) => ({ ...resources[0], ...r })),
              },
            },
          }
        : { proof: "selection-required", deployment: view },
    ),
  );
  await act(async () =>
    root.render(
      <I18nProvider>
        <ProviderImportWizard provider="aws" onBack={() => {}} />
      </I18nProvider>,
    ),
  );
  await act(async () => host.querySelector<HTMLButtonElement>("#linked-kind")!.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
    el.textContent?.includes("ECS"),
  );
  expect(option).toBeDefined();
  await act(async () => option!.click());
  await click("Shared");
  expect(host.querySelector("#linked-name")).toBeNull();
  expect(api.import).not.toHaveBeenCalled();
  await click("Select all");
  expect(host.querySelectorAll('[aria-checked="true"][aria-label]')).toHaveLength(2);
  expect(host.textContent).toContain("shop-db");
}

it("filters an ECS cluster by selected services, edits the suggested links, and keeps the choices on Back", async () => {
  await selectEcs();
  const worker = host.querySelectorAll<HTMLButtonElement>('details [role="checkbox"]')[1]!;
  await act(async () => worker.click());
  await click("Review import");
  const ecs = {
    services: ["shop-web", "shop-worker"],
    resources: [{ id: "db", kind: "rds", services: ["shop-web", "shop-worker"] }],
  };
  expect(api.review).toHaveBeenLastCalledWith(expect.objectContaining({ ecs }));
  expect(host.textContent).not.toContain("billing");
  expect(host.querySelector<HTMLInputElement>("#linked-name")?.value).toBe("shop");
  await click("Back");
  expect(host.querySelectorAll('details [aria-checked="true"]')).toHaveLength(2);
  await click("Review import");
  await click("Import project");
  expect(api.import).toHaveBeenCalledWith(
    expect.objectContaining({ ecs, proof: "signed", name: "shop" }),
  );
  expect(api.push).toHaveBeenCalledWith("/projects/linked/overview");
});

it("requires separate confirmation for an editable Compose draft and opens the normal configuration wizard", async () => {
  await selectEcs();
  await click("Review import");
  await click("Convert to Compose");
  expect(document.body.textContent).toContain("Estimated monthly cost");
  expect(api.import).not.toHaveBeenCalled();
  const create = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Create draft"),
  )!;
  await act(async () => create.click());
  expect(api.import).toHaveBeenCalledWith(
    expect.objectContaining({
      proof: "signed",
      name: "shop",
      asDraft: true,
      ecs: {
        services: ["shop-web", "shop-worker"],
        resources: [{ id: "db", kind: "rds", services: ["shop-web"] }],
      },
    }),
  );
  expect(api.push).toHaveBeenCalledWith(
    expect.stringMatching(/^\/deploy\/.*projectId=linked&mode=config$/),
  );
});
it("requires an explicit change and submits the chosen value once before refreshing live status", async () => {
  const link = {
    ...deployment,
    identity: "test",
    provider: "aws" as const,
    kind: "ecs" as const,
    credentialId: "aws",
    consoleUrl: "https://console.aws.amazon.com",
    syncedAt: "2025-01-01",
    ecs: {
      services: [
        {
          name: "shop",
          id: "arn",
          desired: 2,
          running: 2,
          launch: "FARGATE",
          containers: [],
          routes: [],
          dependsOn: [],
        },
      ],
      resources: [],
    },
  };
  const onRefresh = vi.fn();
  api.controls.mockResolvedValue({
    proof: "guard",
    controls: [{ kind: "scale", target: "shop", current: "2" }],
  });
  api.change.mockResolvedValue({ ...link, change: { status: "accepted" } });
  api.refresh.mockResolvedValue(link);
  await act(async () =>
    root.render(
      <I18nProvider>
        <ProviderControls id="app" disabled={false} link={link} onRefresh={onRefresh} />
      </I18nProvider>,
    ),
  );
  await click("Manage deployment");
  const input = document.body.querySelector<HTMLInputElement>('input[type="number"]')!;
  const apply = [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent === "Apply to production",
  )!;
  for (const n of ["0", "101", "2", "3"]) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, n);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(apply.disabled).toBe(n !== "3");
  }
  expect(api.change).not.toHaveBeenCalled();
  await act(async () => apply.click());
  expect(api.change).toHaveBeenCalledWith({
    projectId: "app",
    identity: "test",
    service: "shop",
    kind: "scale",
    target: "shop",
    value: "3",
    confirmed: true,
    proof: "guard",
  });
  expect(api.refresh).toHaveBeenCalledWith({ projectId: "app", identity: "test" });
  expect(onRefresh).toHaveBeenCalledWith(link);
});
