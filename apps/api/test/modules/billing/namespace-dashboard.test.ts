import { beforeEach, expect, it, vi } from "vitest";
type ExecutionContext = Parameters<typeof namespaceDashboard>[0];

const stores = vi.hoisted(() => ({
  workspaces: vi.fn(),
  owner: vi.fn(),
  initial: vi.fn(),
  namespace: vi.fn(),
  request: vi.fn(),
  plans: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: { cloudWorkspace: { listByOrganization: stores.workspaces } },
}));
vi.mock("@repo/platform/engine/lib/cloud-workspace-scope", () => ({
  cloudBillingOwner: stores.owner,
  ensureDefaultCloudWorkspace: stores.initial,
}));
vi.mock("@repo/platform/engine/lib/openship-cloud", () => ({ ensureNamespace: stores.namespace }));
vi.mock("@repo/platform/engine/lib/oblien-client", () => ({
  getOblienClient: () => ({ namespaces: { dashboardLink: stores.request } }),
}));
vi.mock("@repo/platform/engine/modules/billing/billing-return-url", () => ({
  billingReturnUrl: () => "https://partner.example",
}));
vi.mock("@repo/platform/engine/modules/billing/billing-application.service", () => ({
  listPlans: stores.plans,
}));
vi.mock("@repo/platform/engine/modules/billing/billing.service", () => ({
  assertBillingEnabled: vi.fn(),
}));
vi.mock("@repo/platform/engine/modules/billing/namespace-purchase", () => ({
  issuePurchaseTicket: vi.fn().mockResolvedValue("server-only-ticket"),
}));
import { namespaceDashboard } from "@repo/platform/engine/modules/billing/namespace-dashboard";

const ctx = {
  organizationId: "org-A",
  userId: "user-A",
  sessionKind: "cookie",
} as ExecutionContext;
const fixtureUrl = "https://oblien.com/apps/namespace#obl_ns_link_" + "a".repeat(43);
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("OPENSHIP_CONNECTION_OBLIEN_CLIENT_ID", "app_client_" + "a".repeat(43));
  stores.workspaces.mockResolvedValue([]);
  stores.owner.mockResolvedValue({ workspace: { id: "space-A", planTierId: "free" } });
  stores.namespace.mockResolvedValue("bound-a");
  stores.request.mockResolvedValue({ url: fixtureUrl, namespace: "bound-a", expiresIn: 60 });
  stores.plans.mockResolvedValue({
    plans: [
      {
        id: "hobby",
        availableForPurchase: true,
        billingMode: "monthly",
        name: "Hobby",
        price: { monthly: 1200 },
        resourceLimits: { max_vcpus: 1, max_ram_mb: 2048, max_disk_gb: 32 },
      },
    ],
  });
});
it("takes the namespace from the workspace owner and the subject from the signed-in member", async () => {
  const result = await namespaceDashboard(ctx, { workspaceId: "space-A", purchase: true });
  expect(stores.owner).toHaveBeenCalledWith("org-A", "space-A");
  expect(stores.namespace).toHaveBeenCalledWith("org-A", "space-A");
  const body = stores.request.mock.calls[0][0];
  expect(body).toMatchObject({
    namespace: "bound-a",
    subject: "user-A",
    billing: false,
    purchase: { offers: [{ id: "hobby" }] },
  });
  expect(new URL(body.purchase.orderUrl).origin).toBe("https://partner.example");
  expect(result).toMatchObject({
    workspaceId: "space-A",
    organizationId: "org-A",
    url: fixtureUrl,
  });
});
it("resolves ambiguity before issuing any link", async () => {
  stores.workspaces.mockResolvedValue([
    { id: "one", name: "First" },
    { id: "two", name: "Second" },
  ]);
  expect(await namespaceDashboard(ctx, {})).toMatchObject({
    workspaces: [{ id: "one" }, { id: "two" }],
  });
  expect(stores.request).not.toHaveBeenCalled();
});
it("uses management mode for a paid workspace", async () => {
  stores.owner.mockResolvedValue({ workspace: { id: "space-A", planTierId: "pro" } });
  await namespaceDashboard(ctx, { workspaceId: "space-A", purchase: true });
  expect(stores.request.mock.calls[0][0]).toMatchObject({ billing: true, purchase: undefined });
  expect(stores.plans).not.toHaveBeenCalled();
});
it("rejects mismatched provider bindings and non-dashboard credentials", async () => {
  stores.request.mockResolvedValue({ url: fixtureUrl, namespace: "wrong", expiresIn: 60 });
  await expect(namespaceDashboard(ctx, { workspaceId: "space-A" })).rejects.toThrow(
    /invalid namespace link/,
  );
  stores.request.mockClear();
  await expect(
    namespaceDashboard({ ...ctx, sessionKind: "bearer" }, { workspaceId: "space-A" }),
  ).rejects.toThrow(/signed-in dashboard/);
  expect(stores.request).not.toHaveBeenCalled();
});
