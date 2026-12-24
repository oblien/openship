// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AssistantTarget } from "@repo/contracts";
import { I18nProvider } from "@/components/i18n-provider";
import { AssistantWorkspace } from "./AssistantWorkspace";

const fixture = vi.hoisted(() => ({
  targets: [] as AssistantTarget[],
  enable: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/api/assistant", async (original) => ({
  assistantApi: {
    ...(await original<typeof import("@/lib/api/assistant")>()).assistantApi,
    enable: fixture.enable,
  },
}));
vi.mock("@/hooks/use-scoped-resource", async (original) => ({
  ...(await original<typeof import("@/hooks/use-scoped-resource")>()),
  useResourceScope: () => "test-org",
  useResourceScopeReady: () => true,
  useScopedResource: () => ({
    data: { available: true, enabled: false, targets: fixture.targets },
    loading: false,
    refresh: fixture.refresh,
  }),
  useScopedMutation: () => ({ execute: (run: () => Promise<unknown>) => run(), busy: false }),
}));

it("requires a new host selection when the chosen server disappears", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const local: AssistantTarget = { id: "local", name: "This OpenShip host", kind: "local" };
  const remote: AssistantTarget = { id: "agent-server", name: "Agent server", kind: "server" };
  fixture.targets = [local, remote];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = () =>
    act(async () => {
      root.render(
        <I18nProvider>
          <AssistantWorkspace />
        </I18nProvider>,
      );
    });
  const choose = async (name: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>("#assistant-host")!.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
      item.textContent?.includes(name),
    );
    expect(option).toBeDefined();
    await act(async () => option!.click());
  };
  const enable = () =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("Enable Agents"),
    )!;

  try {
    await render();
    await choose(remote.name);
    expect(host.querySelector("#assistant-host")?.textContent).toContain(remote.name);

    fixture.targets = [local];
    await render();
    expect(host.textContent).toContain("The selected host is no longer available.");
    expect(host.querySelector("#assistant-host")?.textContent).toContain(
      "Choose where your agents run",
    );
    expect(enable().disabled).toBe(true);
    await act(async () => enable().click());
    expect(fixture.enable).not.toHaveBeenCalled();

    await choose(local.name);
    expect(enable().disabled).toBe(false);
    await act(async () => enable().click());
    expect(fixture.enable).toHaveBeenCalledExactlyOnceWith(local.id);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
