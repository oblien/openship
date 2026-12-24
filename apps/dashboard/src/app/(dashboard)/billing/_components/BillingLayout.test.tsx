// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { baseDictionary } from "@/i18n";
import { BillingLayout } from "./BillingLayout";
const h = vi.hoisted(() => ({
  path: "/billing/plans",
  query: "",
  billing: vi.fn(),
  push: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push }),
  usePathname: () => h.path,
  useSearchParams: () => new URLSearchParams(h.query),
}));
vi.mock("@/hooks/use-scoped-resource", () => ({ useResourceScope: () => "owner:org:cloud" }));
vi.mock("@/components/billing/ManagementPlan", () => ({
  ManagementBilling: () => <p>Manage purchase</p>,
}));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.path = "/billing/plans";
  h.query = "";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const render = () =>
  act(async () =>
    root.render(
      <I18nProvider>
        <BillingLayout>
          <p>Plan content</p>
        </BillingLayout>
      </I18nProvider>,
    ),
  );
it("offers only new-plan purchase choices, with Support and no global payment or usage navigation", async () => {
  await render();
  expect(host.querySelector("header h1")?.textContent).toBe(
    baseDictionary.billing.onboarding.compareTitle,
  );
  expect(host.querySelector('a[href="/support"]')).not.toBeNull();
  expect(host.textContent).not.toContain(baseDictionary.billing.tabs.payment);
  expect(host.textContent).not.toContain(baseDictionary.billing.tabs.usage);
  expect(host.querySelector('a[href*="/billing/payment"]')).toBeNull();
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(3);
  const manage = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (b) => b.textContent === baseDictionary.billing.purchase.manage,
  )!;
  await act(async () => manage.click());
  expect(host.textContent).toContain("Manage purchase");
});
it.each(["overview", "usage", "payment", "topups", "invoices", "plans"])(
  "keeps the billing header and page gutters while resolving /billing/%s",
  async (tab) => {
    h.path = "/billing/" + tab;
    h.query = "organizationId=org-b&workspaceId=cws-b";
    await render();
    expect(host.querySelectorAll("header h1")).toHaveLength(1);
    expect(host.querySelector("header h1")?.textContent).toBe(baseDictionary.billing.layout.title);
    expect(host.querySelector("header")?.parentElement?.classList.contains("px-4")).toBe(true);
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(host.textContent).toContain("Plan content");
  },
);
it("does not wrap a scoped plan link or checkout return with new-purchase UI", async () => {
  h.query = "workspaceId=plan-a";
  await render();
  expect(host.querySelector('[role="tab"]')).toBeNull();
  h.query = "workspaceId=plan-a&newServer=1&checkout=success";
  await render();
  expect(host.querySelector('[role="tab"]')).toBeNull();
  expect(host.textContent).toContain("Plan content");
});

it("opens the email product on regular pricing without carrying a compute checkout intent", async () => {
  h.query = "organizationId=org-a&plan=starter&startCheckout=1";
  await render();
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (b) => b.textContent === "Email plans",
  )!;
  await act(async () => tab.click());
  expect(h.push).toHaveBeenCalledWith("/billing/plans?product=email&organizationId=org-a", {
    scroll: false,
  });
  h.query = "product=email&mailPlan=team";
  await render();
  expect(host.querySelector("header h1")?.textContent).toBe("Email plans");
  expect(host.querySelector('[role="tabpanel"]')?.textContent).toBe("Plan content");
});
