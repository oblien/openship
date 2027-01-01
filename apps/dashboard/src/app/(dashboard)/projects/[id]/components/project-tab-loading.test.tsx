// @vitest-environment happy-dom
import {
  simulateProjectHistory,
  useTestPathname,
} from "../../../../../../test/helpers/project-navigation";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { ProjectSettingsProvider, useProjectSettings } from "@/context/ProjectSettingsContext";
import ProjectSettingsContent from "../[[...slug]]/page";

/** Records each tab module the page evaluates. */
const h = vi.hoisted(() => {
  const loaded: string[] = [];
  const tab = (name: string) => () => {
    loaded.push(name);
    return { [name]: () => <section>{name} content</section> };
  };
  const project = { id: "project", name: "Example", slug: "example", activeDeploymentId: "live" };
  return { loaded, tab, info: { project, environments: [] } };
});

vi.mock("./AdvancedSettings", h.tab("AdvancedSettings"));
vi.mock("./BackupSettings", h.tab("BackupSettings"));
vi.mock("./Deployments", h.tab("Deployments"));
vi.mock("./DomainSection", h.tab("DomainSection"));
vi.mock("./DomainSettings", h.tab("DomainSettings"));
vi.mock("./GitSettings", h.tab("GitSettings"));
vi.mock("./HealthTab", h.tab("HealthTab"));
vi.mock("./IncomingWebhooks", h.tab("IncomingWebhooks"));
vi.mock("./LogsSettings", h.tab("LogsSettings"));
vi.mock("./MonitoringTab", h.tab("MonitoringTab"));
vi.mock("./ServicesTab", h.tab("ServicesTab"));
vi.mock("@/components/actions/ProjectActions", h.tab("ProjectActions"));

vi.mock("./OverviewTab", () => ({ OverviewTab: () => <section>Overview content</section> }));
vi.mock("./DraftProjectView", () => ({ DraftProjectView: () => null }));
vi.mock("./ProjectSidebar", () => ({ ProjectSidebar: () => null, ProjectMobileTabs: () => null }));
vi.mock("./ProjectTabSections", () => ({ ProjectTabSections: () => null }));
vi.mock("@/components/topology/ProjectTopologyPage", () => ({ ProjectTopologyPage: () => null }));
vi.mock("@/components/HelpMenu", () => ({ HelpMenu: () => null }));
vi.mock("@/lib/api", async () => ({
  ...(await import("@/lib/api/client")),
  projectsApi: { getCommitStatus: async () => ({ data: { supported: false } }) },
  servicesApi: { list: async () => ({ services: [] }) },
}));
vi.mock("@/hooks/useProjectEndpoints", () => ({
  useProjectInfo: () => ({ data: h.info, isLoading: false, error: null }),
  PROJECT_INFO_NOT_FOUND: "missing",
}));
vi.mock("next/navigation", () => ({
  usePathname: () => useTestPathname(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/context/ModalContext", () => ({ useModal: () => ({ showModal: vi.fn() }) }));
vi.mock("@/context/PlatformContext", () => ({
  usePlatform: () => ({ selfHosted: true, isServerHost: true }),
}));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (text: string) => text,
}));

let root: Root;
let host: HTMLDivElement;
let settings: ReturnType<typeof useProjectSettings>;
function Page() {
  settings = useProjectSettings();
  return <ProjectSettingsContent />;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  simulateProjectHistory();
  window.history.replaceState(null, "", "/projects/project/overview");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("downloads a tab when it opens instead of with the project page", async () => {
  await act(async () =>
    root.render(
      <ProjectSettingsProvider id="project" slug={["overview"]}>
        <Page />
      </ProjectSettingsProvider>,
    ),
  );
  expect(host.textContent).toContain("Overview content");
  expect(h.loaded).toEqual([]);

  await act(async () => settings.setActiveTab("monitoring"));
  await vi.waitFor(() => expect(host.textContent).toContain("MonitoringTab content"));
  expect(h.loaded).toEqual(["MonitoringTab"]);
});
