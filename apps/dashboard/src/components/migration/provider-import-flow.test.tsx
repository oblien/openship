// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCredentialProvider } from "@repo/core";
import { I18nProvider } from "@/components/i18n-provider";
import { ProviderControls } from "./ProviderControls";
import { ProviderImportWizard } from "./ProviderImportWizard";

const api = vi.hoisted(() => ({
  discover: vi.fn(),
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
  await click("Edit connection");
  expect(api.push).toHaveBeenCalledWith(
    "/settings?tab=connections&provider=cloudflare&from=migration&account=cf",
  );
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

async function selectEcs(discover = false) {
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
  if (discover) return;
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

it("shows a settings link without inline credentials and ignores an unrelated provider ID", async () => {
  api.providers.mockResolvedValue({ data: [getCredentialProvider("aws-compute")] });
  api.list.mockResolvedValue({ data: [{ provider: "cloudflare", id: "other-provider" }] });
  await act(async () =>
    root.render(
      <I18nProvider>
        <ProviderImportWizard
          provider="aws"
          initialConnectionId="other-provider"
          onBack={() => {}}
        />
      </I18nProvider>,
    ),
  );
  expect(host.querySelector("form, #linked-kind, #linked-account")).toBeNull();
  expect(api.inventory).not.toHaveBeenCalled();
  await click("Add connection");
  expect(api.push).toHaveBeenCalledWith(
    "/settings?tab=connections&provider=aws&view=add&from=migration",
  );
});

it("offers Add connection inside the AWS picker and routes to Settings without a form", async () => {
  await selectEcs(true);
  expect(host.querySelector("form")).toBeNull();
  expect(host.textContent).not.toContain("Add connection");
  await act(async () => host.querySelector<HTMLButtonElement>("#linked-account")!.click());
  const add = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Add connection"),
  );
  expect(add).toBeDefined();
  await act(async () => add!.click());
  expect(api.push).toHaveBeenCalledWith(
    "/settings?tab=connections&provider=aws&view=add&from=migration",
  );
});

it("scans a connection, shows gaps, reviews suggested members and hands the exact choices to the existing ECS flow", async () => {
  await selectEcs(true);
  const group = { name: "Shop stack", by: "stack", id: "shop" };
  const row = { group, status: "Available", addresses: [], targets: [], priority: 0 };
  const web = {
    ...row,
    id: "cluster/shared",
    name: "shop-web",
    service: "shop-web",
    kind: "ecs",
    priority: 10,
    region: "us-east-1",
    monthlyUsd: 9.01,
  };
  const resources = [
    web,
    { ...web, service: "shop-worker", name: "shop-worker" },
    { ...row, id: "q1", kind: "sqs", name: "jobs", region: "us-east-1" },
    { ...row, id: "q2", kind: "sqs", name: "unrelated", region: "us-east-1" },
    { ...row, id: "q3", group: undefined, kind: "sqs", name: "billing-queue", region: "eu-west-1" },
  ];
  const page = { scope: "us-east-1", ticket: "scoped" };
  api.discover
    .mockResolvedValueOnce({ pages: [page], issues: [], resources: [] })
    .mockResolvedValueOnce({
      pages: [],
      resources,
      issues: [{ source: "Amplify", reason: "denied" }],
    });
  await click("Discover my AWS account");
  expect(api.discover).toHaveBeenLastCalledWith(
    { connectionId: "aws", provider: "aws", page },
    expect.any(AbortSignal),
  );
  expect(host.textContent).toContain("Access denied");
  await click("Shop stack");
  expect(host.textContent).toContain("$18.02");
  expect(host.textContent).toContain("Topology");
  await click("unrelated");
  await act(async () => host.querySelector<HTMLDetailsElement>("summary:last-of-type")!.click());
  await click("billing-queue");
  await click("Choose what to import");
  const related = [
    { kind: "sqs", region: "us-east-1", id: "q1" },
    { kind: "sqs", region: "eu-west-1", id: "q3" },
  ];
  expect(api.review).toHaveBeenCalledWith({
    connectionId: "aws",
    provider: "aws",
    kind: "ecs",
    region: "us-east-1",
    resourceId: "cluster/shared",
    related,
  });
  expect(host.querySelectorAll('[aria-checked="true"][aria-label]')).toHaveLength(2);
  await click("Review import");
  expect(host.querySelector<HTMLInputElement>("#linked-name")?.value).toBe(group.name);
  await click("Import project");
  expect(api.import).toHaveBeenCalledWith(
    expect.objectContaining({
      proof: "signed",
      name: group.name,
      related,
      ecs: {
        services: ["shop-web", "shop-worker"],
        resources: [{ id: "db", kind: "rds", services: ["shop-web"] }],
      },
    }),
  );
});

it("retries just the timed-out scope and keeps results from the other regions", async () => {
  await selectEcs(true);
  const global = { scope: "global", ticket: "global-ticket" };
  const west = { scope: "us-west-2", ticket: "west-ticket" };
  const site = { ...worker, kind: "cloudfront", priority: 1, addresses: [], targets: [] };
  api.discover
    .mockResolvedValueOnce({ pages: [global, west], issues: [], resources: [] })
    .mockResolvedValueOnce({ pages: [], issues: [], resources: [site] })
    .mockResolvedValueOnce({
      pages: [],
      issues: [{ source: "Load balancers", reason: "timeout" }],
      resources: [],
    })
    .mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValueOnce({
      pages: [],
      issues: [],
      resources: [{ ...site, id: "app", kind: "lambda", name: "checkout", region: west.scope }],
    });
  await click("Discover my AWS account");
  const summary = host.querySelector<HTMLElement>("summary.disclosure-summary")!;
  expect(summary.querySelector(".disclosure-chevron")).not.toBeNull();
  await act(async () => summary.click());
  expect(host.textContent).toContain("Load balancers · Timed out");
  await click("Retry");
  expect(host.textContent).toContain("Couldn’t retry this region");
  expect(host.textContent).toContain("storefront");
  await click("Retry");
  expect(api.discover).toHaveBeenCalledTimes(5);
  expect(api.discover).toHaveBeenLastCalledWith(
    { connectionId: "aws", provider: "aws", page: west },
    expect.any(AbortSignal),
  );
  expect(host.textContent).not.toContain("Timed out");
  expect(host.textContent).toContain("checkout");
  expect(host.textContent).toContain("storefront");
});

it("opens the only matching site from its certificate without ever selecting the certificate as a deployment", async () => {
  await selectEcs(true);
  const page = { scope: "global", ticket: "ticket" };
  const base = { status: "Available", addresses: [], targets: [], priority: 0 };
  const site = {
    ...base,
    kind: "cloudfront",
    id: "cdn",
    name: "storefront",
    priority: 1,
    targets: [{ address: "tls", label: "TLS", supporting: true }],
  };
  const cert = {
    ...base,
    kind: "acm",
    name: "example.org",
    id: "cert",
    addresses: ["tls"],
    region: "us-east-1",
  };
  api.discover
    .mockResolvedValueOnce({ pages: [page], issues: [], resources: [] })
    .mockResolvedValueOnce({ pages: [], issues: [], resources: [site, cert] });
  await click("Discover my AWS account");
  await click("All resources");
  await click("example.org");
  expect(host.querySelector("#discovery-primary")?.textContent).not.toContain(cert.name);
  expect(api.review).not.toHaveBeenCalled();
  expect(host.querySelector("#discovery-primary")?.textContent).toContain(site.name);
  await click("Review import");
  expect(api.review).toHaveBeenLastCalledWith({
    connectionId: "aws",
    provider: "aws",
    resourceId: site.id,
    kind: "cloudfront",
    related: [{ kind: "acm", region: "us-east-1", id: cert.id }],
  });
});

it("does not create a project from certificates, zones or storage, even with a misleading rank", async () => {
  await selectEcs(true);
  const page = { scope: "us-east-1", ticket: "east-ticket" };
  const resources = ["acm", "route53", "efs", "ec2", "rds"].map((kind) => ({
    kind,
    name: kind + "-only",
    id: kind,
    priority: 10,
    addresses: [],
    targets: [],
    status: "Available",
  }));
  api.discover
    .mockResolvedValueOnce({ pages: [page], issues: [], resources: [] })
    .mockResolvedValueOnce({ pages: [], issues: [], resources });
  await click("Discover my AWS account");
  expect(host.textContent).toContain("No new applications found");
  for (const resource of resources) {
    const row = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(resource.name),
    );
    expect(row?.disabled).toBe(true);
    row?.click();
  }
  expect(host.querySelector("#discovery-primary")).toBeNull();
  expect(api.review).not.toHaveBeenCalled();
  expect(api.import).not.toHaveBeenCalled();
});

it("builds one project from a site, a manually selected function and its suggested database", async () => {
  await selectEcs(true);
  const page = { scope: "us-east-1", ticket: "east-ticket" };
  const base = { ...worker, addresses: [], targets: [], priority: 0, region: page.scope };
  const site = { ...base, id: "site", name: "shop", kind: "amplify", priority: 8 };
  const fn = {
    ...base,
    kind: "lambda",
    id: "fn",
    name: "checkout",
    priority: 9,
    targets: [{ address: "db", label: "Endpoint", inferred: true }],
  };
  const db = { ...base, kind: "rds", id: "db", name: "orders", addresses: ["db"] };
  const cert = { ...base, kind: "acm", id: "cert", name: "certificate" };
  api.discover
    .mockResolvedValueOnce({ pages: [page], issues: [], resources: [] })
    .mockResolvedValueOnce({ pages: [], issues: [], resources: [site, fn, db, cert] });
  await click("Discover my AWS account");
  expect(host.textContent).not.toContain("certificate");
  await click("All resources");
  expect(host.textContent).toContain("certificate");
  await click("Suggested projects");
  await click("shop");
  expect(host.textContent).toContain("Recommended");
  await act(async () => host.querySelector<HTMLElement>("summary.disclosure-summary")!.click());
  await click("checkout");
  expect(host.textContent).toContain("Added manually");
  expect(host.textContent).toContain("Inferred · Endpoint · checkout");
  await click("orders");
  expect(host.querySelectorAll('button[aria-checked="true"]')).toHaveLength(3);
  await click("Review import");
  expect(api.review).toHaveBeenCalledWith({
    provider: "aws",
    connectionId: "aws",
    resourceId: "site",
    kind: "amplify",
    region: page.scope,
    related: [
      { kind: "lambda", id: "fn", region: page.scope },
      { kind: "rds", id: "db", region: page.scope },
    ],
  });
  expect(api.import).not.toHaveBeenCalled();
});

it("stops scheduling requests after cancel and keeps completed pages available", async () => {
  await selectEcs(true);
  const pages = ["global", "east", "west", "south"].map((scope) => ({ scope, ticket: scope }));
  api.discover.mockImplementation(({ page }) => {
    if (!page) return Promise.resolve({ pages, issues: [], resources: [] });
    if (page.scope === "global")
      return Promise.resolve({
        pages: [],
        issues: [],
        resources: [{ ...worker, kind: "cloudfront", priority: 0, targets: [], addresses: [] }],
      });
    return new Promise(() => {});
  });
  await click("Discover my AWS account");
  expect(api.discover).toHaveBeenCalledTimes(4);
  await click("Stop scan");
  expect(api.discover.mock.calls[2]?.[1].aborted).toBe(true);
  expect(host.textContent).toContain("storefront");
  await click("Back");
  expect(host.querySelector("#linked-kind")).not.toBeNull();
});

it("bounds a large account scan and labels an incomplete inventory", async () => {
  await selectEcs(true);
  const pages = ["east", "west", "north", "south"].map((scope) => ({ scope, ticket: scope }));
  api.discover.mockImplementation(async ({ page }) => {
    if (!page) return { pages, issues: [], resources: [] };
    return {
      pages: [],
      issues: [],
      resources: Array.from({ length: 5000 }, (_, i) => ({
        kind: "sqs",
        region: page.scope,
        id: "queue-" + i,
        name: "queue-" + i,
        status: "Available",
        priority: 0,
        targets: [],
        addresses: [],
      })),
    };
  });
  await click("Discover my AWS account");
  expect(host.textContent).toContain("10000 resources");
  expect(host.textContent).toContain("Scan limit reached");
  expect(host.textContent).toContain("Show more");
  expect(api.discover.mock.calls.some(([input]) => input.page?.scope === "south")).toBe(false);
});

it("opens a Git-owned Worker instead of starting another import", async () => {
  api.inventory.mockResolvedValue([{ ...worker, projectId: "git", ownership: "git" }]);
  await render();
  await click("Git deployment");
  expect(api.push).toHaveBeenCalledWith("/projects/git/overview");
  expect(api.review).not.toHaveBeenCalled();
});
