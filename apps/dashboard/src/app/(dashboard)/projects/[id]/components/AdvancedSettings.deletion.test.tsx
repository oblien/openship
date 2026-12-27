// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { AdvancedSettings } from "./AdvancedSettings";

const h = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  toggle: vi.fn(), preview: vi.fn(),
}));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({ projectData: h.project, servicesData: { services: [] } }),
}));
vi.mock("@/context/AuthContext", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => ({ selfHosted: false }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (value: string) => value,
}));
vi.mock("@/lib/api", () => ({ projectsApi: { toggle: h.toggle, deletionPreview: h.preview } }));
vi.mock("@/lib/api/connections", () => ({ connectionsApi: { consumers: async () => ({ data: [] }) } }));
vi.mock("@/hooks/useProjectEndpoints", () => ({ invalidateProjectCaches: vi.fn() }));
vi.mock("./BuildSettings", () => ({ BuildSettings: () => null }));
vi.mock("@/components/rollback/ProjectRollbackSettings", () => ({
  ProjectRollbackSettings: () => null,
}));
vi.mock("@/components/project-settings/CloudStaticHosting", () => ({
  CloudStaticHosting: () => null,
}));

beforeEach(() => {
  h.project = { id: "project", name: "App", deployTarget: "cloud", activeDeploymentId: "release" };
});
const deleteButton = () => {
  const html = renderToStaticMarkup(<AdvancedSettings onDeleteProject={() => {}} />);
  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  return buttons.find(
    (button) => button.includes("Delete Project") || button.includes("Deleting"),
  )!;
};

it("offers plan migration only for a deployed Cloud project with a source server", () => {
  const render = () => renderToStaticMarkup(<AdvancedSettings onDeleteProject={() => {}} />);
  const hint = baseDictionary.projectSettings.advanced.migration.planDescription;
  expect(render()).not.toContain(hint);
  h.project.serverId = "source";
  expect(render()).toContain(hint);
  h.project.activeDeploymentId = null;
  expect(render()).not.toContain(hint);
});

it("keeps deletion available and omits container lifecycle settings for AWS releases", () => {
  h.project.deployTarget = "aws";
  h.project.awsRelease = { kind: "node" };
  const html = renderToStaticMarkup(<AdvancedSettings onDeleteProject={() => {}} />);
  expect(html).toContain("Amazon Web Services");
  expect(html).toContain(baseDictionary.projectSettings.advanced.projectStatus.title);
  expect(html).not.toContain(baseDictionary.importProject.buildSettings.healthCheck.title);
  expect(html).toContain("Delete Project");
});

it("shows loading and disables deletion while the project's deletion operation is running", () => {
  h.project.deletionInProgress = true;
  h.project.lifecycleOperation = { kind: "delete", status: "running" };
  const button = deleteButton();
  expect(button).toContain("Deleting");
  expect(button).toContain('aria-busy="true"');
  expect(button).toContain('disabled=""');
  expect(button).toContain("animate-spin");
});

it("allows retrying failed cleanup instead of leaving a permanent loading button", () => {
  h.project.deletionInProgress = true;
  h.project.lifecycleOperation = { kind: "delete", status: "failed", error: "cleanup failed" };
  const button = deleteButton();
  expect(button).toContain("Delete Project");
  expect(button).not.toContain('disabled=""');
  expect(button).not.toContain('aria-busy="true"');
});

it.each(["stop", "delete", "stale"])("opens only the reviewed deployment from server usage (%s)", async action => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const remove = vi.fn();
  h.toggle.mockReset().mockResolvedValue({ success: true });
  h.preview.mockReset().mockResolvedValue({ success: false });
  const search = action === "stale" ? "review=stop&deployment=old" : `review=${action}&deployment=release`;
  window.history.replaceState(null, "", "/projects/project/advanced?" + search);
  try {
    await act(async () => root.render(<AdvancedSettings onDeleteProject={remove} />));
    expect(h.toggle).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");
    if (action === "stop") {
      const confirm = document.querySelector<HTMLButtonElement>('[role="alertdialog"] button:last-child')!;
      expect(confirm.textContent).toContain("Stop project");
      await act(async () => confirm.click());
      expect(h.toggle).toHaveBeenCalledExactlyOnceWith("project", false, "release");
    } else if (action === "delete") {
      expect(h.preview).toHaveBeenCalledWith("project");
      const dialog = document.querySelector('[aria-modal="true"]')!;
      const input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
      const submit = [...dialog.querySelectorAll("button")].at(-1)!;
      expect(submit.disabled).toBe(true);
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "App");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => submit.click());
      expect(remove).toHaveBeenCalledWith(expect.objectContaining({ expectedDeploymentId: "release", wipeVolumes: false }));
    } else {
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(h.preview).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => root.unmount());
    window.history.replaceState(null, "", "/");
    host.remove();
    vi.unstubAllGlobals();
  }
});
