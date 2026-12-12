// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { WorkspaceManageModal } from "./WorkspaceManageModal";

const api = vi.hoisted(() => ({ getHome: vi.fn(), toggle: vi.fn() }));
vi.mock("@/lib/api", () => ({ projectsApi: api }));
vi.mock("@/lib/auth-client", () => ({ authClient: { organization: {} } }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

it.each(["aws", "server", "unsupported"])("checks whether every running project can pause before changing a mixed workspace (%s)", async target => {
  api.getHome.mockResolvedValue({ projects: [
    { id: "first", name: "First", deployTarget: "server" },
    { id: "second", name: "Second", deployTarget: target, activeDeploymentId: "live" },
  ] });
  api.toggle.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <I18nProvider><WorkspaceManageModal organizationId="org" organizationName="Workspace"
        onClose={vi.fn()} onDeleted={vi.fn()} /></I18nProvider>,
    ));
    const button = [...host.querySelectorAll("button")].find(b => b.textContent === "Stop all projects")!;
    expect(button.disabled).toBe(target === "unsupported");
    await act(async () => button.click());
    expect(api.toggle.mock.calls).toEqual(target === "unsupported" ? [] : [["first", false], ["second", false]]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
