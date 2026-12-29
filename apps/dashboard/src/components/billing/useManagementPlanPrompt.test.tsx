// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PRICING } from "@repo/core";
import type { ManagementState } from "@repo/contracts";
import { useManagementPlanPrompt } from "./useManagementPlanPrompt";
import { PlatformProvider } from "@/context/PlatformContext";
import { ServerForm } from "@/components/servers/server-form";
import { ApiError, setActiveOrganizationId } from "@/lib/api/client";
import { baseDictionary } from "@/i18n";

const h = vi.hoisted(() => ({
  proceed: vi.fn(),
  user: "owner",
  org: "org-one",
  cloud: "cloud-one",
  get: vi.fn(),
  startTrial: vi.fn(),
  purchase: vi.fn(),
  resumeCheckout: vi.fn(),
  cancelCheckout: vi.fn(),
  saveServer: vi.fn(),
  testServer: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: h.user }, session: { activeOrganizationId: h.org } } }),
}));
vi.mock("@/context/CloudResourceContext", () => ({ useCloudResourceKey: () => h.cloud }));
vi.mock("@/lib/api/management", () => ({ managementApi: h }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: h.toast }) }));
vi.mock("@/lib/api", async () => ({
  getApiErrorMessage: (await import("@/lib/api/client")).getApiErrorMessage,
  systemApi: {
    createServerEntry: h.saveServer,
    testConnection: h.testServer,
    hasNativeFilePicker: () => false,
  },
}));

let root: Root, host: HTMLDivElement;
let state: ManagementState;
function Harness() {
  const plan = useManagementPlanPrompt();
  return <>
    <form aria-label="Server connection"><input aria-label="SSH host" /></form>
    <button onClick={() => plan.checkAdd(h.proceed)}>Add server</button>
    {plan.dialog}
  </>;
}
const render = () => act(async () => root.render(<Harness />));
const open = async () => { await render(); await click("Add server"); };
const dialog = () => document.querySelector('[role="dialog"]');
const form = () => host.querySelector('form[aria-label="Server connection"]');
function button(text: string) {
  const result = [...document.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === text,
  );
  expect(result, text).toBeDefined();
  return result!;
}
const click = (text: string) => act(async () => button(text).click());

beforeEach(() => {
  vi.resetAllMocks();
  setActiveOrganizationId(null);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  h.user = "owner";
  h.org = "org-one";
  h.cloud = "cloud-one";
  state = {
    pricing: PRICING.management,
    purchasesAvailable: true,
    cloudIncluded: false,
    active: false,
    serverLimit: 0,
    connectedServers: 0,
    pendingCheckout: false,
    subscription: null,
    change: null,
  };
  h.get.mockImplementation(async () => structuredClone(state));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  setActiveOrganizationId(null);
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens checkout on Add and preserves the form with one billing read", async () => {
  await render();
  expect(h.get).not.toHaveBeenCalled();
  expect(dialog()).toBeNull();
  await click("Add server");
  expect(h.get).toHaveBeenCalledTimes(1);
  expect(form()).not.toBeNull();
  expect(document.querySelector('a[href="/billing/manage"]')).toBeNull();
  expect(document.body.textContent).toContain("OpenShip Manage");
  expect(document.querySelector('a[href^="/billing/plans"]')).toBeNull();
  const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
  h.purchase.mockImplementation(async () => {
    state.pendingCheckout = true;
    return { url: "https://checkout.stripe.com/inline" };
  });
  await click("Continue to checkout");
  expect(h.purchase).toHaveBeenCalledWith({
    servers: PRICING.management.includedServers,
    plan: "basic",
    returnMode: "tab",
    idempotencyKey: expect.any(String),
  });
  expect(openWindow).toHaveBeenCalledWith("https://checkout.stripe.com/inline", "_blank", "noopener,noreferrer");
  expect(document.querySelector('a[href="https://checkout.stripe.com/inline"]')?.getAttribute("rel")).toBe("noopener noreferrer");
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(form()).not.toBeNull();
  Object.assign(state, { pendingCheckout: false, active: true, serverLimit: 3 });
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(form()).not.toBeNull();
});

it("keeps an invalid provider link out of checkout and its fallback", async () => {
  const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
  h.purchase.mockResolvedValue({ url: "https://outside.example.test/private-session" });
  await open();
  await click("Continue to checkout");
  expect(openWindow).not.toHaveBeenCalled();
  expect(document.body.innerHTML).not.toContain("private-session");
  expect(document.body.textContent).toContain(baseDictionary.billing.checkoutUnavailable.checkoutTitle);
  expect(form()).not.toBeNull();
});

it("selects Priority through the shared plan and submits its identity without granting access", async () => {
  await open();
  expect(document.querySelector<HTMLInputElement>('input[type="radio"][value="basic"]')?.checked).toBe(true);
  expect(document.body.textContent).toContain("Email support");
  expect(document.body.textContent).toContain("Priority support");
  expect(document.body.textContent).toContain("$10");
  await act(async () => document.querySelector<HTMLInputElement>('input[type="radio"][value="priority"]')!.click());
  vi.stubGlobal("desktop", { isDesktop: true });
  h.purchase.mockResolvedValue({ url: null, kind: "quote", monthlyCents: 1000, amountDueNow: 500, quoteId: "priority-quote" });
  await click("Continue to checkout");
  expect(h.purchase).toHaveBeenCalledWith({ servers: 5, plan: "priority", returnMode: "desktop", idempotencyKey: expect.any(String) });
  expect(form()).not.toBeNull();
});

it.each([
  { active: true, connected: 1, limit: 2, available: true },
  { active: true, connected: 2, limit: 2, available: false },
  { active: false, connected: 0, limit: 0, available: false },
])("checks the current SSH allowance only on Add ($connected / $limit)", async ({ active, connected, limit, available }) => {
  Object.assign(state, { active, connectedServers: connected, serverLimit: limit });
  await open();
  expect(h.get).toHaveBeenCalledTimes(1);
  expect(h.proceed).toHaveBeenCalledTimes(available ? 1 : 0);
  expect(!!dialog()).toBe(!available);
  if (!available) {
    await click(baseDictionary.servers.providerPicker.viewOptions);
    expect(h.proceed).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(h.purchase).not.toHaveBeenCalled();
  }
});

it("resumes or cancels a saved checkout before offering another purchase", async () => {
  state.pendingCheckout = true;
  const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
  h.resumeCheckout.mockResolvedValue({ url: "https://checkout.stripe.com/saved" });
  h.cancelCheckout.mockImplementation(async () => {
    state.pendingCheckout = false;
    return { canceled: true };
  });
  await open();
  expect(document.body.textContent).not.toContain("Continue to checkout");
  await click("Resume checkout");
  expect(openWindow).toHaveBeenCalledWith("https://checkout.stripe.com/saved", "_blank", "noopener,noreferrer");
  await click("Cancel checkout");
  expect(h.cancelCheckout).toHaveBeenCalledTimes(1);
  expect(button("Continue to checkout").disabled).toBe(false);
  expect(form()).not.toBeNull();
});

it("waits for confirmed payment, then continues setup and stops polling", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  state.pendingCheckout = true;
  await open();
  expect(form()).not.toBeNull();
  Object.assign(state, { pendingCheckout: false, active: true, serverLimit: 3 });
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(form()).not.toBeNull();
  expect(h.proceed).toHaveBeenCalledTimes(1);
  expect(h.get).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(h.get).toHaveBeenCalledTimes(2);
});

it("lets a server admin open setup when they cannot read billing", async () => {
  h.get.mockRejectedValue(new ApiError(403, "Forbidden", {}));
  await open();
  expect(h.proceed).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
  expect(h.purchase).not.toHaveBeenCalled();
});

it.each([
  { status: 402, code: "MANAGEMENT_PLAN_REQUIRED", prompt: true },
  { status: 402, code: "OTHER_PLAN_REQUIRED", prompt: false },
  { status: 403, code: "PERMISSION_DENIED", prompt: false },
])("handles SSH refusal $code without losing entered credentials", async ({ status, code, prompt }) => {
  h.saveServer.mockRejectedValue(new ApiError(status, "Refused", {code}));
  await act(async () => root.render(<PlatformProvider selfHosted={false}><ServerForm onSaved={vi.fn()} /></PlatformProvider>));
  const fill = async (placeholder: string, value: string) => {
    const field = host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return field;
  };
  const ssh = await fill("123.45.67.89", "server.example.test");
  const password = await fill("Enter server password", "test-only");
  expect(h.get).not.toHaveBeenCalled();
  await click(baseDictionary.servers.form.saveAndContinue);
  expect(h.saveServer).toHaveBeenCalledOnce();
  expect(!!dialog()).toBe(prompt);
  expect(h.get).toHaveBeenCalledTimes(prompt ? 1 : 0);
  if (prompt) {
    await act(async () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label]')!.click());
    expect(dialog()).toBeNull();
  }
  expect(ssh.isConnected && ssh.value).toBe("server.example.test");
  expect(password.isConnected && password.value).toBe("test-only");
});

it.each([
  { action: "save", switchTo: "workspace" },
  { action: "test", switchTo: "workspace" },
  { action: "save", switchTo: "account" },
  { action: "test", switchTo: "account" },
])("discards a late SSH $action response after switching $switchTo", async ({ action, switchTo }) => {
  const onSaved = vi.fn();
  const operation = action === "save" ? h.saveServer : h.testServer;
  let finish!: (value: unknown) => void;
  operation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(state, { active: true, serverLimit: 2 });
  const renderForm = () => act(async () => root.render(
    <PlatformProvider selfHosted={false}><ServerForm onSaved={onSaved} /></PlatformProvider>,
  ));
  await renderForm();
  const input = (placeholder: string) =>
    host.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  const fill = async (field: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const hostField = "123.45.67.89";
  const passwordField = "Enter server password";
  await fill(input(hostField), "host.example.test");
  await fill(input(passwordField), "temporary-test-value");
  await click(action === "save" ? baseDictionary.servers.form.saveAndContinue : baseDictionary.servers.form.testConnection);
  expect(operation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sshHost: "host.example.test" }));
  if (switchTo === "workspace") await act(async () => setActiveOrganizationId("org-two"));
  else {
    h.user = "second-account";
    await renderForm();
  }
  expect(input(hostField).value).toBe("");
  expect(input(passwordField).value).toBe("");
  await act(async () => finish({ id: "previous-org-server", ok: true, message: "Connection succeeded" }));
  expect(onSaved).not.toHaveBeenCalled();
  expect(h.toast).not.toHaveBeenCalled();
});

it.each(["user", "org", "cloud"] as const)(
  "discards checkout results after switching %s",
  async (scope) => {
    let finish!: (value: unknown) => void;
    h.purchase.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
    await open();
    await click("Continue to checkout");
    h[scope] = "another";
    await render();
    await act(async () => finish({ url: "https://checkout.stripe.com/previous" }));
    expect(openWindow).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(form()).not.toBeNull();
  },
);

it("discards a previous workspace's late allowance response", async () => {
  let finish!: (value: ManagementState) => void;
  h.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await open();
  h.org = "org-two";
  await render();
  await act(async () => finish({ ...state, active: true, serverLimit: 10 }));
  expect(h.proceed).not.toHaveBeenCalled();
  expect(dialog()).toBeNull();
});

it("resumes server setup after an explicit trial activation without opening checkout", async () => {
  state.trial = { status: "eligible" };
  h.startTrial.mockImplementationOnce(async () => {
    state = {
      ...state, active: true, serverLimit: 3,
      trial: { status: "active", endsAt: "2027-01-23T12:00:00Z" },
    };
    return state;
  });
  await open();
  expect(h.startTrial).not.toHaveBeenCalled();
  expect(h.proceed).not.toHaveBeenCalled();
  await click(baseDictionary.billing.managementPlans.startTrial);
  expect(h.startTrial).toHaveBeenCalledOnce();
  expect(h.purchase).not.toHaveBeenCalled();
  expect(h.proceed).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});
