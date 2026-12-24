// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { encodeProjectSlug, encodeUploadSlug } from "@/utils/repoSlug";
import { DEFAULT_CONFIG, INITIAL_STATE } from "@/context/deployment/types";
import type { DeploymentContextType } from "@/context/deployment/types";
import DeployRepository from "./page";

const api = vi.hoisted(() => ({
  search: "",
  slug: "ZXhhbXBsZS9kZW1v", // base64url("example/demo")
  initializeFromRepo: vi.fn(),
  initializeFromLocal: vi.fn(),
  initializeFromUpload: vi.fn(),
  initializeFromProject: vi.fn(),
  updateConfig: vi.fn(),
  rescanWithBranch: vi.fn(),
  rescanWithComposePath: vi.fn(),
  toast: vi.fn(),
  push: vi.fn(),
  listBranches: vi.fn(),
  getBranchPage: vi.fn(),
  sidebar: vi.fn(),
  startDeployment: vi.fn(),
  rememberDestination: vi.fn(),
  estimateComputeDestination: vi.fn(async () => ({ computeHourly: 0.02, diskMonthly: 4, ipv4Hourly: 0.005 })),
  updateDeployDefaults: vi.fn(),
  serverCount: 0,
  workers: false,
  selfHosted: true,
  config: null as unknown as DeploymentContextType["config"],
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ slug: api.slug }),
  useSearchParams: () => new URLSearchParams(api.search),
  useRouter: () => ({ push: api.push }),
}));
vi.mock("@/context/DeploymentContext", () => ({
  useDeployment: () => ({
    config: api.config,
    state: INITIAL_STATE,
    startDeployment: api.startDeployment,
    isRescanning: false,
    initializeFromRepo: api.initializeFromRepo,
    initializeFromLocal: api.initializeFromLocal,
    initializeFromUpload: api.initializeFromUpload,
    initializeFromProject: api.initializeFromProject,
    updateConfig: api.updateConfig,
    rescanWithBranch: api.rescanWithBranch,
    rescanWithComposePath: api.rescanWithComposePath,
  }),
  useOptionalDeployment: () => ({
    config: api.config,
    state: INITIAL_STATE,
    startDeployment: api.startDeployment,
    isRescanning: false,
    initializeFromRepo: api.initializeFromRepo,
    initializeFromLocal: api.initializeFromLocal,
    initializeFromUpload: api.initializeFromUpload,
    initializeFromProject: api.initializeFromProject,
    updateConfig: api.updateConfig,
    rescanWithBranch: api.rescanWithBranch,
    rescanWithComposePath: api.rescanWithComposePath,
  }),
}));
vi.mock("@/context/PlatformContext", () => ({
  usePlatform: () => ({ selfHosted: api.selfHosted, baseDomain: "example.test", deployMode: "self-hosted" }),
  canUseCloudConnection: () => true,
}));
vi.mock("@/lib/api/compute-destinations", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api/compute-destinations")>(),
  estimateComputeDestination: api.estimateComputeDestination,
  getReleasePricing: vi.fn(async () => ({
    currency: "USD", machines: [{ id: "small", perMinute: .0034 }, { id: "xlarge", perMinute: .08 }],
    monthly: [{ label: "CloudFront HTTPS requests", quantity: 1, unit: "million requests", rate: 1, perMillionRequests: true }],
    assumptions: "US viewers", billingNotes: "Public on-demand rates", sources: [],
  })),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { organization: { getActiveMemberRole: async () => ({ data: {role: "admin"} }) } }, useSession: () => ({ data: null, isPending: false }) }));
vi.mock("@/components/toast", () => ({ useToast: () => ({ toast: api.toast }) }));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? key),
}));
vi.mock("@/components/shared/ServerSelector", () => ({
  useServerSelection: ({ readOnly, destinationKind }: { readOnly: boolean; destinationKind?: string }) => ({
    rows: Array.from({ length: api.serverCount }, (_, i) => ({ id: String(i) })),
    selected: api.serverCount ? { id: "0", name: "Production" } : null,
    ready: api.serverCount > 0,
    loading: false,
    error: null,
    automaticCloud: false,
    readOnly,
    requiresExplicitChoice: destinationKind === "server",
    remember: api.rememberDestination,
  }),
  ServerSelectorView: () => null,
}));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: { providers: async () => ({data: [{id: "cloudflare",label: "Cloudflare"}]}), list: async () => ({ data: [
    {id: "dns", name: "Team DNS", provider: "cloudflare", status: "active"},
    ...(api.workers ? [
      { id: "worker", name: "Publishing", provider: "cloudflare", status: "active", publicFields: { accountId: "1".repeat(32), manageWorkers: "on", manageDns: "on" } },
      { id: "other-worker", name: "Alternate Worker", provider: "cloudflare", status: "active", publicFields: { accountId: "2".repeat(32), manageWorkers: "on" } },
    ] : []),
    { id: "azure", name: "Azure", status: "active", provider: "azure-compute" },
    { id: "inactive", name: "Old AWS account", status: "inactive", provider: "aws-compute" },
    { id: "account", name: "AWS test", status: "active", provider: "aws-compute" },
    { id: "other", name: "Second AWS account", status: "active", provider: "aws-compute", publicFields: { administratorAccess: "on" } },
  ] }) },
}));
vi.mock("@/lib/api/dns", () => ({ dnsApi: { inspectRoute: async () => ({ records: [] }), listCredentialZones: async () => ({data: [{ id: "zone", name: "example.com", accountId: "1".repeat(32) }, { id: "foreign", name: "other.com", accountId: "2".repeat(32) }]}) } }));
vi.mock("@/lib/api/settings", () => ({ settingsApi: { updateDeployDefaults: api.updateDeployDefaults } }));
vi.mock("./components/ServerRuntimePicker", () => ({
  useServerRuntimeSelection: () => ({}),
  default: () => null,
}));
vi.mock("./components/Sidebar", async (original) => {
  const { default: Sidebar } = await original<typeof import("./components/Sidebar")>();
  return { default: (props: import("react").ComponentProps<typeof Sidebar>) => {
    api.sidebar(props);
    return <Sidebar {...props} />;
  } };
});
vi.mock("./components/DomainSettings", () => ({ default: () => <div>Domain editor</div> }));
vi.mock("@/components/import-project/MonorepoDomains", () => ({ MonorepoDomains: () => <div>Domain editor</div> }));
vi.mock("@/hooks/useLocalDeployGate", () => ({ useLocalDeployGate: () => ({ blocks: () => false }) }));
vi.mock("./components/CloneStrategyNudge", () => ({ useCloneStrategyGate: () => ({}) }));
vi.mock("@/context/GitContext", () => ({ useGit: () => ({ icon: "git-branch", definition: { webBaseUrl: "https://example.test" } }) }));
vi.mock("@/context/CloudContext", () => ({ useDefaultDomainType: () => "free", useCloud: () => ({ requireCloud: async () => true }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: api.toast }) }));
vi.mock("@/context/ModalContext", () => ({ useModal: () => ({ showModal: vi.fn(), hideModal: vi.fn() }) }));
vi.mock("@/components/actions/DeployActions", () => ({ DeployActions: () => null }));
vi.mock("@/components/import-project/DeployGitHubChecks", () => ({
  DeployGitHubChecks: () => null,
}));
vi.mock("@/components/import-project/ProjectSettings", () => ({ default: () => null }));
vi.mock("@/components/import-project/BuildSettings", () => ({ default: () => null }));
vi.mock("@/components/import-project/DockerSettings", () => ({ default: () => null }));
// This harness replaces context with a plain object. Bypass only the memo
// boundary so rerendered drafts propagate to the real service controls.
vi.mock("@/components/import-project/ComposeServices", async importOriginal => {
  const original = await importOriginal<{ default: { type: React.ComponentType } }>();
  return { default: original.default.type };
});
vi.mock("@/components/import-project/MonorepoApps", () => ({ default: () => null }));
vi.mock("@/components/import-project/RoutingSection", () => ({ default: () => null }));
vi.mock("@/components/project-settings/ReadinessSection", () => ({ default: () => null }));
vi.mock("@/hooks/useComposeReview", () => ({ ComposeChangeSummary: () => null }));
vi.mock("@/lib/api/github", () => ({ githubApi: { listBranches: api.listBranches } }));
vi.mock("@/lib/api/projects", () => ({ projectsApi: { getBranchPage: api.getBranchPage } }));

let root: Root;
let container: HTMLDivElement;

async function renderPage() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<DeployRepository />);
  });
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === label && !item.closest("[hidden]"));
}
async function click(label: string) {
  const control = button(label);
  expect(control, label).toBeDefined();
  await act(async () => control!.click());
}
const copy = baseDictionary.deploy;
const next = baseDictionary.settings.common.next;

beforeEach(async () => {
  vi.clearAllMocks();
  api.updateConfig.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.slug = "ZXhhbXBsZS9kZW1v";
  api.serverCount = 0;
  api.workers = false;
  api.selfHosted = true;
  api.search = "";
  api.startDeployment.mockImplementation(async options => options?.saveConfigOnly ? "project-1" : "build-1");
  api.config = {
    ...DEFAULT_CONFIG,
    owner: "example",
    repo: "demo",
    branch: "main",
    branches: [],
    branchPage: 0,
    branchesHasMore: false,
  };
  api.initializeFromRepo.mockResolvedValue({
    success: false,
    error: 'Compose path "deploy/prod/docker-compose.yml" was not found in the repository',
    errorType: "api_error",
  });
  api.initializeFromLocal.mockResolvedValue({ success: false });
  api.initializeFromUpload.mockResolvedValue({ success: false });
  api.initializeFromProject.mockResolvedValue({ success: false });
  api.rescanWithBranch.mockResolvedValue({ success: true });
  api.rescanWithComposePath.mockResolvedValue({ success: true });
  api.listBranches.mockResolvedValue({
    data: [{ name: "main" }, { name: "feature-x" }],
    pagination: { page: 1, perPage: 100, hasMore: false },
  });
  api.getBranchPage.mockResolvedValue({
    data: [{ name: "main" }, { name: "feature-x" }],
    pagination: { page: 1, perPage: 100, hasMore: false },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("ignores stale stack and name hints on bookmarked upload URLs", async () => {
  api.slug = encodeUploadSlug("folder-session");
  api.search = "stack=nextjs&name=old-name&projectId=existing";
  api.initializeFromUpload.mockResolvedValue({ success: true });
  await renderPage();
  expect(api.initializeFromUpload).toHaveBeenCalledWith("folder-session", { projectId: "existing" });
  expect(api.initializeFromRepo).not.toHaveBeenCalled();
});

it.each([
  { destinations: 2, existing: false, lockedUpload: false, review: true },
  { destinations: 1, existing: false, lockedUpload: false, review: true },
  { destinations: 2, existing: true, lockedUpload: false, review: false },
  { destinations: 2, existing: false, lockedUpload: true, review: false },
])("passes an editable destination picker=$review with $destinations destinations, existing=$existing, upload=$lockedUpload", async ({ destinations, existing, lockedUpload, review }) => {
  api.serverCount = destinations;
  api.config.serverId = "0";
  if (existing) api.config.projectId = "existing-project";
  if (lockedUpload) api.config.uploadSessionId = "upload";
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();
  await click(copy.setup.full);
  const props = api.sidebar.mock.lastCall?.[0];
  expect(props?.destinationReady).toBe(true);
  if (review) expect(props.reviewDestination?.selected.id).toBe("0");
  else expect(props.reviewDestination).toBeUndefined();
});

it("opens the badge link at Destination with the branch and own-server choice preserved", async () => {
  api.slug = "b2JsaWVuL29wZW5zaGlwLWJhZGdlLWRlbW8";
  api.search = "destination=server&branch=main";
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();
  expect(api.initializeFromRepo).toHaveBeenCalledWith("oblien", "openship-badge-demo", undefined,
    expect.objectContaining({ branch: "main" }));
  expect(button(next)?.disabled).toBe(true);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain(baseDictionary.billing.workspaces.destination);
  await click(copy.setup.full);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(api.sidebar.mock.lastCall?.[0]).toMatchObject({
    destinationReady: false, reviewDestination: { requiresExplicitChoice: true },
  });
});

it("preserves edits across steps and views, then submits once from Review", async () => {
  api.serverCount = 1;
  api.config.noPublicRoute = true;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();
  expect(button(copy.setup.guided)?.getAttribute("aria-pressed")).toBe("true");
  expect(button(copy.sidebar.deploy)).toBeUndefined();
  const nameField = () => container.querySelector<HTMLInputElement>("#deploy-project-name");
  const name = nameField()!;
  expect(name.closest("[hidden]")).toBeNull();
  api.updateConfig.mockImplementationOnce(patch => { Object.assign(api.config, patch); });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "storefront");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(api.updateConfig).toHaveBeenCalledWith({ projectName: "storefront" });
  await click(next);
  expect(api.rememberDestination).toHaveBeenCalledTimes(1);
  expect(document.activeElement?.textContent).toBe(copy.setup.configuration);
  expect(nameField()).toBeNull();
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(baseDictionary.importProject.routingSection.title);
  await click(next);
  const editor = baseDictionary.importProject.environmentVariables.textEditor;
  await click(editor.edit);
  const text = container.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(text, "APP_MODE=preview");
    text.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button(next)?.disabled).toBe(true);
  expect(button(copy.targetStep.back)?.disabled).toBe(true);
  api.updateConfig.mockImplementationOnce(patch => { Object.assign(api.config, patch); });
  await click(editor.apply);
  expect(api.config.envVars).toEqual([expect.objectContaining({ key: "APP_MODE", value: "preview" })]);
  const row = () => container.querySelector<HTMLInputElement>('[data-env-index="0"] input');
  const draft = row();
  await click(copy.targetStep.back);
  await click(copy.setup.full);
  expect(button(copy.sidebar.deploy)).toBeDefined();
  expect(nameField()?.value).toBe("storefront");
  await click(copy.setup.guided);
  await click(next);
  expect(row()).toBe(draft);
  expect(row()?.value).toBe("APP_MODE");
  expect(button(copy.sidebar.deploy)).toBeUndefined();
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(copy.setup.review);
  expect(container.querySelector("ol li:first-child bdi")?.textContent).toBe("storefront · Production");
  expect(api.startDeployment).not.toHaveBeenCalled();
  await click(copy.sidebar.deploy);
  expect(api.startDeployment).toHaveBeenCalledTimes(1);
  expect(api.push).toHaveBeenCalledWith("/build/build-1");
});

it("lets the user switch views during a single scan and opens the chosen form", async () => {
  api.search = "branch=feature-x";
  api.serverCount = 1;
  let finish!: () => void;
  api.initializeFromRepo.mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ success: true });
  }));
  await renderPage();

  const pending = () => container.querySelector('[role="status"][aria-busy="true"]');
  expect(pending()?.getAttribute("aria-label")).toContain("example/demo · feature-x");
  expect(pending()?.textContent).toContain(copy.page.projectNameLabel);
  expect(button(copy.setup.guided)?.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelectorAll("aside ol li")).toHaveLength(5);
  expect(container.querySelectorAll("button")).toHaveLength(2);
  expect(button(copy.setup.full)?.closest('[aria-busy="true"]')).toBeNull();

  await click(copy.setup.full);
  expect(button(copy.setup.full)?.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector("aside ol")).toBeNull();
  expect(container.querySelector("aside")?.textContent).toContain("example/demo");
  expect(container.querySelector("aside")?.textContent).toContain("feature-x");
  expect(container.querySelector("input")).toBeNull();
  expect(api.sidebar).not.toHaveBeenCalled();

  await act(async () => finish());
  expect(pending()).toBeNull();
  expect(button(copy.setup.full)?.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector("#deploy-project-name")).toBeTruthy();
  expect(button(copy.sidebar.deploy)).toBeDefined();
  await click(copy.setup.guided);
  expect(container.querySelector("h1")?.textContent).toBe(baseDictionary.billing.workspaces.destination);
  expect(api.initializeFromRepo).toHaveBeenCalledTimes(1);
  expect(api.startDeployment).not.toHaveBeenCalled();
});

it.each(["settings", "compose"])("keeps Configuration first during the %s loading state", async (kind) => {
  if (kind === "compose") {
    api.slug = encodeProjectSlug("project-1");
    api.search = "reviewCompose=1";
  } else {
    api.search = "projectId=project-1&mode=config";
  }
  api.config.projectId = "project-1";
  let finish!: () => void;
  api.initializeFromProject.mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ success: true });
  }));
  await renderPage();
  expect(container.querySelector('[role="status"]')?.getAttribute("aria-label")).toContain(copy.skeleton.settings1);
  expect(container.textContent).not.toContain(copy.page.projectNameLabel);
  await click(copy.setup.full);
  expect(container.textContent).toContain(copy.page.projectNameLabel);
  await click(copy.setup.guided);
  expect(container.textContent).not.toContain(copy.page.projectNameLabel);
  await act(async () => finish());
  expect(container.querySelector("h1")?.textContent).toBe(copy.setup.configuration);
  expect(api.initializeFromProject).toHaveBeenCalledTimes(1);
  expect(api.initializeFromRepo).not.toHaveBeenCalled();
});

it("keeps a single view switcher first in the active sidebar", async () => {
  api.serverCount = 1;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();

  function expectSwitcherFirst(selected: string) {
    const groups = container.querySelectorAll(`[role="group"][aria-label="${copy.setup.title}"]`);
    expect(groups).toHaveLength(1);
    const sidebar = groups[0].closest("aside")!;
    expect(sidebar.closest("[hidden]")).toBeNull();
    expect(sidebar.querySelector("button")).toBe(button(copy.setup.guided));
    expect([...groups[0].querySelectorAll('button[aria-pressed="true"]')]).toEqual([button(selected)]);
    const steps = sidebar.querySelector("ol[aria-label]");
    if (selected === copy.setup.guided) {
      expect(groups[0].closest("fieldset")?.nextElementSibling).toBe(steps!.parentElement);
    } else {
      expect(steps).toBeNull();
    }
  }

  expectSwitcherFirst(copy.setup.guided);
  const destinationSidebar = button(next)!.closest("aside")!;
  const stepIcons = () => [...container.querySelectorAll("aside ol[aria-label] [data-icon]")].map(icon => icon.getAttribute("data-icon"));
  expect(stepIcons()).toEqual(["server", "sliders", "route", "key", "list-check"]);
  expect(destinationSidebar.querySelector("ol")!.parentElement!.nextElementSibling).toBe(button(next));
  expect(destinationSidebar.textContent).not.toContain(copy.targetStep.previewTitle);
  await click(next);
  expectSwitcherFirst(copy.setup.guided);
  const configurationSidebar = button(next)!.closest("aside")!;
  expect(stepIcons()).toEqual(["check", "sliders", "route", "key", "list-check"]);
  const actions = configurationSidebar.querySelector("ol")!.parentElement!.nextElementSibling!;
  expect([...actions.querySelectorAll("button")]).toEqual([button(copy.targetStep.back), button(next)]);
  expect(actions.nextElementSibling?.textContent).toContain("example/demo");
  await click(copy.setup.full);
  expectSwitcherFirst(copy.setup.full);
  expect(container.querySelector("h1")?.classList.contains("sr-only")).toBe(true);
  await click(copy.setup.guided);
  await click(copy.targetStep.back);
  expectSwitcherFirst(copy.setup.guided);
});

it("saves the checked destination and keeps rollback and backups collapsed in Configuration", async () => {
  api.serverCount = 1;
  api.config.deployTarget = "server";
  api.config.serverId = "0";
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();

  const label = [...container.querySelectorAll("label")].find(item => item.textContent === copy.targetStep.saveDefault)!;
  const checkbox = document.getElementById(label.htmlFor)!;
  expect(checkbox.getAttribute("role")).toBe("checkbox");
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
  await act(async () => label.click());
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).not.toContain(copy.targetStep.rollbackTitle);
  expect(container.textContent).not.toContain(copy.summary.rollbackAuto);
  await click(next);
  expect(api.updateDeployDefaults).toHaveBeenCalledExactlyOnceWith({ defaultDeployTarget: "server", defaultServerId: "0" });

  const summary = [...container.querySelectorAll("summary")].find(item => item.textContent === copy.targetStep.rollbackTitle)!;
  const disclosure = summary.closest("details")!;
  expect(summary.closest("[hidden]")).toBeNull();
  expect(disclosure.open).toBe(false);
  expect(disclosure.textContent).not.toContain(copy.targetStep.rollbackHint);
  await act(async () => {
    summary.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(disclosure.open).toBe(true);
  expect(disclosure.textContent).toContain(copy.targetStep.rollbackHint);
  await click(copy.setup.full);
  expect([...container.querySelectorAll("summary")].filter(item => item.textContent === copy.targetStep.rollbackTitle)).toEqual([summary]);
  expect(disclosure.open).toBe(true);
});

it("keeps Environment active when rescanning changes a single app to Compose", async () => {
  api.serverCount = 1;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();
  await click(next);
  await click(next);
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(copy.checklist.environment);

  api.config = { ...api.config, projectType: "services", serviceDeploymentMode: "services" };
  await act(async () => root.render(<DeployRepository />));
  expect(container.querySelector("h1")?.textContent).toBe(copy.checklist.environment);
  expect(container.querySelectorAll("ol[aria-label] > li")).toHaveLength(5);
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(copy.setup.review);
  expect(api.startDeployment).not.toHaveBeenCalled();
});

it("deploys from Full form through the existing destination review", async () => {
  api.serverCount = 2;
  api.config.noPublicRoute = true;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  await renderPage();
  await click(copy.setup.full);
  await click(copy.sidebar.deploy);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog).toBeTruthy();
  expect(api.startDeployment).not.toHaveBeenCalled();
  const confirm = [...dialog.querySelectorAll("button")].find(item => item.textContent?.trim() === copy.sidebar.deploy)!;
  await act(async () => confirm.click());
  expect(api.startDeployment).toHaveBeenCalledTimes(1);
});

it("separates server Compose routing and environment before saving from Review", async () => {
  api.config.projectId = "project-1";
  api.config.projectType = "services";
  api.config.serviceDeploymentMode = "services";
  api.search = "projectId=project-1&mode=config";
  api.serverCount = 1;
  api.initializeFromProject.mockResolvedValue({ success: true, savedTarget: true });
  await renderPage();
  expect(container.querySelectorAll("ol[aria-label] > li")).toHaveLength(5);
  expect(button(copy.sidebar.saveChanges)).toBeUndefined();
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(baseDictionary.importProject.routingSection.title);
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(copy.checklist.environment);
  await click(next);
  await click(copy.sidebar.saveChanges);
  expect(api.startDeployment).toHaveBeenCalledExactlyOnceWith({ saveConfigOnly: true });
  expect(api.push).toHaveBeenCalledWith("/projects/project-1/advanced");
});

describe("deploy page failed first scan (#1666)", () => {
  it("shows the branch selector and compose-path field inline with the error", async () => {
    await renderPage();
    const text = container.textContent ?? "";
    // The scan error is shown inline, not as the only content.
    expect(text).toContain('Compose path "deploy/prod/docker-compose.yml" was not found');
    // The steering controls survive the failed scan.
    expect(text).toContain("Compose file");
    expect(text).toContain("Try again");
    const branchTrigger = [...container.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("main"),
    );
    expect(branchTrigger, "branch selector showing the current branch").toBeDefined();
    // The old full-page error is gone: it offered only leaving the wizard.
    expect(text).not.toContain("Back to Library");
    expect(text).not.toContain("Import Repository");
  });

  it("keeps the full-page error for a slug with no repository to steer", async () => {
    api.slug = "not-a-slug";
    await renderPage();
    const text = container.textContent ?? "";
    expect(text).toContain("Back to Library");
    expect(text).not.toContain("Path to your compose file");
  });
});

it.each(["github", "gitlab"])("offers AWS checkout for an eligible %s site without a server", async (gitProvider) => {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, gitProvider, options: { ...api.config.options, workloadType: "static" } };
  await renderPage();
  const radios = Array.from(container.querySelectorAll<HTMLInputElement>('fieldset input[type="radio"]'));
  expect(radios.map(radio => radio.value)).toEqual(["server", "aws", "cloudflare"]);
  expect(radios[0].checked).toBe(true);
  const awsCard = radios[1].closest("label")!;
  expect(awsCard.textContent).toContain("S3 and CloudFront");
  expect(awsCard.querySelector("img")?.getAttribute("src")).toContain("aws.svg");
  await act(async () => awsCard.click());
  expect(api.updateConfig).toHaveBeenCalledWith(expect.objectContaining({
    deployTarget: "aws", serverId: undefined, workspaceId: undefined,
    awsRelease: expect.objectContaining({ kind: "static" }),
  }));
});

it("keeps the controller builder out of the hosted control plane", async () => {
  api.selfHosted = false;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, options: { ...api.config.options, workloadType: "static" } };
  await renderPage();
  expect(container.querySelector('input[value="cloudflare"]')).toBeNull();
});

it.each(["static", "nextjs", "express"] as const)("selects a Workers connection and routes %s through the publishing account", async (framework) => {
  api.workers = true;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  const web = framework !== "static";
  api.config = { ...api.config, gitProvider: "github", framework,
    options: { ...api.config.options, hasServer: web, workloadType: web ? "web" : "static" } };
  api.updateConfig.mockImplementation(patch => {
    api.config = { ...api.config, ...(typeof patch === "function" ? patch(api.config) : patch) };
    root.render(<DeployRepository />);
  });
  await renderPage();
  const destination = container.querySelector<HTMLInputElement>('input[value="cloudflare"]')!;
  expect(destination.closest("label")?.querySelector("img")?.getAttribute("src")).toContain("cloudflare.svg");
  await act(async () => destination.click());
  expect(api.config.cloudflareRelease).toEqual({ kind: web ? "node" : "static", credentialId: "worker" });
  expect(api.config.awsRelease).toBeUndefined();
  expect(container.textContent).toContain("Publishing");
  expect(container.textContent).not.toContain("Build machine");
  expect(!!container.querySelector('input[aria-label="Startup file"]')).toBe(framework === "express");
  if (framework === "nextjs") {
    expect(container.textContent).toContain("vinext");
    expect(container.textContent).toContain("OpenNext");
  }
  expect(button(next)?.disabled).toBe(false);
  await click(next);
  await click(next);
  const included = container.querySelector<HTMLInputElement>('input[type="radio"][value="included"]')!;
  const group = included.closest("fieldset")!;
  expect(included.checked).toBe(true);
  expect(group.textContent).toContain("*.workers.dev");
  expect([...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map(radio => radio.value))
    .toEqual(["included", "cloudflare"]);
  await act(async () => group.querySelector<HTMLInputElement>('input[value="cloudflare"]')!.click());
  expect(button(next)?.disabled).toBe(true);
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Choose domain"]')!.click());
  const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(options.some(option => option.textContent === "other.com")).toBe(false);
  await act(async () => options.find(option => option.textContent === "example.com")!.click());
  await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"][value="root"]')!.click());
  expect(api.config.hostingRoutes).toMatchObject([{ hostname: "example.com" }]);
  expect(api.config.hostingRoutes![0].dnsCredentialId).toBeUndefined();
  expect(button(next)?.disabled).toBe(false);
  await click(next);
  await click(next);
  expect(container.textContent).toContain("example.com");
  expect(container.textContent).not.toContain("CodeBuild");
  expect(container.textContent).not.toContain("CloudFront");
});

it("uses the server picker directly for sources without a managed release target", async () => {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, gitProvider: "unregistered", options: { ...api.config.options, workloadType: "static" } };
  await renderPage();
  expect(container.querySelector('input[value="aws"]')).toBeNull();
  expect(container.querySelector('input[value="server"]')).toBeNull();
  expect(container.querySelector('section[aria-label="Destination"]')).not.toBeNull();
});

it("defaults an empty AWS selection to the first active AWS account", async () => {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  const awsRelease = { kind: "static" as const, credentialId: "", region: "eu-west-1" };
  api.config = { ...api.config, deployTarget: "aws", awsRelease };
  await renderPage();
  expect(api.updateConfig).toHaveBeenCalledWith({ awsRelease: { ...awsRelease, credentialId: "account" } });
});

it("uses the chosen AWS account and offers the CloudFront custom hostname in Routing", async () => {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, deployTarget: "aws", framework: "express",
    awsRelease: { kind: "node", credentialId: "other", region: "us-east-1", entrypoint: "dist/index.js" },
    options: { ...api.config.options, hasServer: true, workloadType: "web" } };
  await renderPage();
  expect(api.updateConfig).not.toHaveBeenCalledWith(expect.objectContaining({ awsRelease: expect.anything() }));
  const aws = container.querySelector<HTMLInputElement>('input[type="radio"][value="aws"]')!;
  expect(aws.checked).toBe(true);
  expect(aws.closest("label")?.textContent).toContain("Lambda");
  api.updateConfig.mockClear();
  await act(async () => aws.click());
  expect(api.updateConfig).not.toHaveBeenCalled();
  const cache = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Cache public HTML"]')!;
  expect(cache.getAttribute("aria-checked")).toBe("true");
  await act(async () => cache.click());
  expect(api.updateConfig).toHaveBeenCalledWith({ awsRelease: { ...api.config.awsRelease, pageCache: false } });
  const downloads = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Build cache"]')!;
  expect(downloads.getAttribute("aria-checked")).toBe("true");
  await act(async () => downloads.click());
  expect(api.updateConfig).toHaveBeenCalledWith({ awsRelease: { ...api.config.awsRelease, buildCache: false } });
  const startup = container.querySelector<HTMLInputElement>('input[aria-label="Startup file"]')!;
  expect(startup.closest("details")?.querySelector("summary")?.textContent).toContain("dist/index.js");
  expect(startup.value).toBe("dist/index.js");
  expect(button(next)?.disabled).toBe(false);
  expect(container.querySelector("aside ol")?.textContent).toContain(baseDictionary.importProject.routingSection.title);
  await click(next);
  await click(next);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain(baseDictionary.importProject.routingSection.title);
  const included = container.querySelector<HTMLInputElement>('input[type="radio"][value="included"]')!;
  expect(included.checked).toBe(true);
  const group = included.closest("fieldset")!;
  expect([...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map(radio => radio.value))
    .toEqual(["included", "cloudflare", "digitalocean", "manual"]);
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).not.toBe("Free");
  const cloudflare = group.querySelector<HTMLInputElement>('input[value="cloudflare"]')!;
  expect(cloudflare.closest("label")?.querySelector("img")?.getAttribute("src")).toContain("cloudflare.svg");
  expect(container.querySelector('input[placeholder="app.example.com"]')).toBeNull();
  api.updateConfig.mockImplementation(patch => {
    api.config = { ...api.config, ...(typeof patch === "function" ? patch(api.config) : patch) };
    root.render(<DeployRepository />);
  });
  await act(async () => cloudflare.click());
  expect(button(next)?.disabled).toBe(true);
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Choose domain"]')!.click());
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent === "example.com")!.click());
  expect(button(next)?.disabled).toBe(true);
  await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"][value="root"]')!.click());
  expect(api.config.hostingRoutes).toMatchObject([{ hostname: "example.com", dnsCredentialId: "dns" }]);
  expect(button(next)?.disabled).toBe(false);
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Add domain"]')!.click());
  expect(button(next)?.disabled).toBe(true);
  const manual = [...container.querySelectorAll<HTMLInputElement>('input[value="manual"]')].find(input => !input.closest("[hidden]"));
  await act(async () => manual!.click());
  const name = container.querySelector<HTMLInputElement>('input[placeholder="app.example.com"]')!;
  async function typeHost(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await typeHost("Example.com");
  expect(button(next)?.disabled).toBe(true);
  expect(container.textContent).toContain("This hostname already has a route");
  await typeHost("docs.example.net");
  expect(api.config.hostingRoutes).toMatchObject([{ hostname: "example.com", dnsCredentialId: "dns" }, { hostname: "docs.example.net" }]);
  expect(button(next)?.disabled).toBe(false);
  await click(next);
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain(copy.checklist.environment);
  await click(next);
  const summary = container.querySelector(`section[aria-label="${copy.buildSummary.title}"]`)!;
  expect(summary.querySelectorAll('img[src="/provider-logos/aws.svg"]')).toHaveLength(1);
  expect(summary.textContent?.match(/CodeBuild/g)).toHaveLength(1);
  expect(summary.textContent).toContain("AWS Lambda");
  expect(summary.textContent).toContain("example.com, docs.example.net");
  expect(summary.textContent).not.toContain(copy.summary.rollbackAuto);
  const prices = button("Show price breakdown")!;
  expect(prices.closest("[hidden]")).toBeNull();
  await act(async () => prices.click());
  const breakdown = document.getElementById(prices.getAttribute("aria-controls")!)!;
  expect(breakdown.hidden).toBe(false);
  expect(breakdown.querySelector("table")?.textContent).toContain("CloudFront HTTPS requests");
  await act(async () => summary.querySelector("button")!.click());
  expect(container.querySelector('[aria-current="step"]')?.textContent).toContain(baseDictionary.billing.workspaces.destination);
});

it("accepts Next.js web hosting with an automatically detected Lambda entry", async () => {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, deployTarget: "aws", framework: "nextjs",
    awsRelease: { kind: "node", credentialId: "other", region: "us-east-1" },
    options: { ...api.config.options, hasServer: true, workloadType: "web" } };
  await renderPage();
  const startup = container.querySelector<HTMLInputElement>('input[aria-label="Startup file"]')!;
  const details = startup.closest("details")!;
  const machine = [...container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')]
    .find(b => b.textContent?.includes("Small"))!;
  expect(machine.textContent).toContain("$0.0034/min");
  await act(async () => machine.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("CodeBuild · Linux ARM64");
  expect(dialog.textContent).toContain("USD/min");
  expect(dialog.textContent).not.toContain("Custom machine size");
  const row = dialog.querySelector<HTMLInputElement>('input[value="xlarge"]')!;
  expect(row.closest("label")?.textContent).toContain("64 GiB");
  await act(async () => row.click());
  expect(api.updateConfig).not.toHaveBeenCalledWith({ awsRelease: { ...api.config.awsRelease, buildSize: "xlarge" } });
  await act(async () => dialog.querySelector<HTMLButtonElement>("footer button:last-child")!.click());
  expect(api.updateConfig).toHaveBeenCalledWith({ awsRelease: { ...api.config.awsRelease, buildSize: "xlarge" } });
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toContain("Automatic");
  await act(async () => details.querySelector("summary")!.click());
  expect(details.open).toBe(true);
  expect(startup.value).toBe("");
  expect(button(next)?.disabled).toBe(false);
});

it("offers searchable regions supported by the release and submits the selected code", async () => {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, deployTarget: "aws", framework: "express",
    awsRelease: {kind: "node", credentialId: "account", region: "us-east-1"},
    options: { ...api.config.options, hasServer: true, workloadType: "web" } };
  await renderPage();
  const region = container.querySelector<HTMLButtonElement>('button[aria-label="Region"]')!;
  expect(region.textContent).toContain("Virginia");
  await act(async () => region.click());
  const list = document.querySelector('[role="listbox"]')!;
  expect(list.textContent).toContain("eu-west-1");
  expect(list.textContent).not.toContain("eu-south-1");
  const searchInput = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "Ireland");
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(1);
  await act(async () => list.querySelector<HTMLButtonElement>('[role="option"]')!.click());
  expect(api.updateConfig).toHaveBeenCalledWith({ awsRelease: { ...api.config.awsRelease, region: "eu-west-1" } });
});

it("requires valid AWS placement even when a server is already available", async () => {
  api.serverCount = 1;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, deployTarget: "aws", awsRelease: { kind: "static", credentialId: "account", region: "" } };
  await renderPage();
  expect(button(next)?.disabled).toBe(true);
});

async function openAwsStack() {
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.updateConfig.mockImplementation(patch => {
    api.config = { ...api.config, ...(typeof patch === "function" ? patch(api.config) : patch) };
    root.render(<DeployRepository />);
  });
  await renderPage();
  const radios = Array.from(container.querySelectorAll<HTMLInputElement>('fieldset input[type="radio"]'));
  expect(radios.map(item => item.value)).toEqual(["server", "aws"]);
  expect(radios[1].closest("label")?.textContent).toContain("Managed containers · ECS Fargate");
  await act(async () => radios[1].click());
  expect(api.config.awsRelease).toMatchObject({ kind: "compose", credentialId: "other", compose: { confirmed: false } });
  const buildHint = container.querySelector<HTMLButtonElement>(`button[aria-label="${copy.targetStep.options.buildMachine} info"]`);
  expect(container.textContent).not.toContain("Amazon ECR");
  if (api.config.services.some(item => item.build)) {
    await act(async () => buildHint!.click());
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain("Amazon ECR");
    await act(async () => buildHint!.click());
  } else {
    expect(buildHint).toBeNull();
    expect(container.textContent).toContain("Prebuilt images");
  }
  expect(container.querySelector('a[href*="view=repair"]')?.getAttribute("href")).toContain("provider=aws&account=account");
  expect(button(next)?.disabled).toBe(false);
  await click(next);
}

async function chooseAwsField(label: string, option: string, recommended?: string) {
  const field = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  await act(async () => field.click());
  const entries = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  if (recommended) {
    const suggestions = entries.filter(entry => entry.textContent?.includes("Recommended"));
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].textContent).toContain(recommended);
  }
  await act(async () => entries.find(entry => entry.textContent?.includes(option))!.click());
}

const service = { ports: [] as string[], volumes: [] as string[], dependsOn: [] as string[], environment: {} };

it("recommends run modes from Compose dependencies in separate service cards without overriding edits", async () => {
  api.config = { ...api.config, projectType: "services", serviceDeploymentMode: "services", services: [
    { ...service, name: "api", image: "example/app:1", volumes: ["uploads:/uploads"],
      dependsOn: ["setup"], advanced: { dependsOnConditions: { setup: "service_completed_successfully" } } },
    { ...service, name: "setup", image: "example/app:1" },
  ] };
  await openAwsStack();
  const control = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const app = control("Run mode for api").closest("section")!;
  const setup = control("Run mode for setup").closest("section")!;
  expect(app).not.toBe(setup);
  expect(app.parentElement).toBe(setup.parentElement);
  expect(app.querySelector("h4")?.textContent).toBe("api");
  expect(app.textContent).not.toContain("Recommended");
  expect(control("Run mode for api").textContent).toContain("Always running");
  expect(control("Run mode for setup").textContent).toContain("Run on deploy");
  expect(setup.textContent).not.toContain("Recommended");
  const calls = api.updateConfig.mock.calls.length;
  await act(async () => control("About One-off ECS task for setup").click());
  expect(setup.querySelector('[role="tooltip"]')?.textContent).toContain("Another service depends");
  await act(async () => control("About shared file storage for api").click());
  expect(app.querySelector('[role="tooltip"]')?.textContent).toContain("Amazon EFS");
  expect(setup.querySelector('[role="tooltip"]')).toBeNull();
  expect(api.updateConfig.mock.calls).toHaveLength(calls);
  await chooseAwsField("Run mode for setup", "Always running", "Run on deploy");
  expect(setup.textContent).not.toContain("Recommended");
  expect(api.config.awsRelease?.compose?.services.setup.target).toBe("fargate");
  expect(container.textContent).toContain("Choose “Run on deploy” for setup");
  expect(button(next)?.disabled).toBe(true);
  await chooseAwsField("Run mode for setup", "Run on deploy", "Run on deploy");
  expect(setup.textContent).not.toContain("Recommended");
  expect(button(next)?.disabled).toBe(false);
});

it("keeps the shared and service environment dialogs the same width, even when empty", async () => {
  api.config = { ...api.config, projectType: "services", serviceDeploymentMode: "services",
    services: [{ ...service, name: "worker", image: "example/app:1" }] };
  await openAwsStack();
  await click(next);
  await click(next);
  const serviceEditor = [...container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')]
    .find(item => !item.closest("[hidden]") && item.textContent?.includes("worker"));
  expect(container.querySelector('aside [role="checkbox"]')).toBeNull();
  for (const trigger of [button(baseDictionary.importProject.composeServices.shared.manage)!, serviceEditor!]) {
    await act(async () => trigger.click());
    const dialog = document.querySelector<HTMLElement>('[data-modal-surface] [role="dialog"]')!;
    const surface = dialog.closest<HTMLElement>("[data-modal-surface]")!;
    expect(surface.style.width).toBe("100%");
    expect(surface.style.maxWidth).toBe("760px");
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(dialog.isConnected).toBe(false);
  }
});

it("places approval below Deploy in Full form and resets it when the cost assumptions change", async () => {
  api.config = { ...api.config, projectType: "services", serviceDeploymentMode: "services",
    services: [{ ...service, name: "worker", build: "." }] };
  await openAwsStack();
  await click(copy.setup.full);
  const deploy = button(copy.sidebar.deploy)!;
  const approvals = deploy.closest("aside")!.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
  expect(approvals).toHaveLength(1);
  expect(approvals[0].parentElement?.previousElementSibling?.contains(deploy)).toBe(true);
  await act(async () => approvals[0].click());
  expect(api.config.awsRelease?.compose?.confirmed).toBe(true);
  const slider = container.querySelector<HTMLInputElement>('section[aria-label="Monthly cost estimate"] input[type="range"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "1");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(api.config.awsRelease?.compose?.confirmed).toBe(false);
  expect(button(copy.sidebar.deploy)?.disabled).toBe(true);
});

it("configures AWS Compose services, shared CloudFront routing, cost review and explicit approval", async () => {
  api.config = { ...api.config, gitProvider: "github", projectType: "services", serviceDeploymentMode: "services", services: [
    { ...service, name: "web", build: ".", ports: ["8080:3000"], volumes: ["uploads:/uploads"] },
    { ...service, name: "db", image: "postgres:16", volumes: ["data:/var/lib/postgresql/data"] },
    { ...service, name: "cache", image: "redis:7" },
    { ...service, name: "cleanup", image: "acme/task:1" },
  ] };
  await openAwsStack();
  expect(api.config.awsRelease?.compose?.services).toEqual({
    web: { target: "fargate", efs: true }, db: { target: "postgres" },
    cache: { target: "valkey" }, cleanup: { target: "fargate" },
  });
  expect(container.textContent).toContain("Secrets Manager");
  expect(container.textContent).toContain("The database starts empty");
  expect(container.textContent).toContain("Managed cache");
  expect(container.textContent).toContain("Fixed size");
  await chooseAwsField("CPU for web", "1 vCPU");
  await chooseAwsField("Capacity for db", "Automatic scaling");
  expect(container.textContent).toContain("Amazon Aurora Serverless v2");
  await chooseAwsField("Run mode for cleanup", "Run on a schedule");
  expect(button(next)?.disabled).toBe(true);
  const schedule = container.querySelector<HTMLInputElement>('input[placeholder="rate(1 hour)"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(schedule, "rate(2 hours)");
    schedule.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(baseDictionary.importProject.routingSection.title);
  expect(container.querySelectorAll('button[aria-label^="Public HTTPS route"]')).toHaveLength(1);
  const expose = container.querySelector<HTMLButtonElement>('button[aria-label="Public HTTPS route for web"]')!;
  const intro = expose.closest("section")!.previousElementSibling!;
  expect(intro.querySelector("h2")?.textContent).toBe(baseDictionary.importProject.routingSection.title);
  expect(intro.textContent).toContain("Turn on public HTTPS");
  expect(intro.closest("[hidden]")).toBeNull();
  await act(async () => expose.click());
  expect(container.textContent).toContain("Public requests go through Amazon CloudFront");
  expect(api.config.awsRelease?.compose?.services.web).toMatchObject({ cpu: 1024, memory: 2048, path: "/", port: 3000 });
  expect(api.config.awsRelease?.compose?.services.db.databaseMode).toBe("aurora");
  expect(button(next)?.disabled).toBe(false);
  expect(container.querySelector<HTMLInputElement>('input[value="included"]')?.checked).toBe(true);
  const providers = container.querySelector('section[aria-label="web"] fieldset')!;
  expect([...providers.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map(item => item.value))
    .toEqual(["included", "cloudflare", "digitalocean", "manual"]);
  expect(providers.querySelector("label")?.textContent).toContain("CloudFront");
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(copy.checklist.environment);
  const editors = [...container.querySelectorAll('button[aria-haspopup="dialog"]')].filter(
    item => !item.closest("[hidden]") && item.textContent?.includes(baseDictionary.importProject.composeServices.card.envVars),
  );
  expect(editors).toHaveLength(4);
  for (const [index, item] of api.config.services.entries()) expect(editors[index].textContent).toContain(item.name);
  await click(next);
  expect(container.textContent).toContain("Application Load Balancer");
  expect(container.textContent).not.toContain(copy.checklist.title);
  const resources = container.querySelector('section[aria-label="AWS resources"]')!;
  const estimate = container.querySelector('section[aria-label="Monthly cost estimate"]')!;
  expect(resources.contains(estimate)).toBe(false);
  expect(estimate.contains(button("Compare server costs")!)).toBe(true);
  expect(button("List")?.getAttribute("aria-pressed")).toBe("true");
  const beforeViewChange = api.updateConfig.mock.calls.length;
  await click("Topology");
  expect(button("Topology")?.getAttribute("aria-pressed")).toBe("true");
  expect(resources.querySelector('button[aria-label="Expand topology"]')).toBeTruthy();
  await click("List");
  expect(api.updateConfig.mock.calls.length).toBe(beforeViewChange);
  expect(resources.textContent).toContain("Application Load Balancer");
  expect(estimate.querySelector('[role="checkbox"]')).toBeNull();
  const approval = () => button(copy.sidebar.deploy)!.closest("aside")!.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
  expect(approval().parentElement?.textContent).toContain("I approve resource creation in Second AWS account");
  expect(approval().parentElement?.previousElementSibling?.contains(button(copy.sidebar.deploy)!)).toBe(true);
  expect(api.estimateComputeDestination).not.toHaveBeenCalled();
  await click("Compare server costs");
  expect(api.estimateComputeDestination).toHaveBeenCalledWith(expect.objectContaining({
    provider: "aws", region: "us-east-1", credentialId: "other",
  }));
  expect(container.textContent).toContain("One virtual server");
  expect(button("Compare server costs")?.getAttribute("aria-expanded")).toBe("true");
  expect(estimate.textContent).toContain("Docker Compose on EC2");
  expect(estimate.textContent).toContain("Choose managed containers");
  expect(estimate.textContent).toContain("Choose one server");
  expect(container.querySelector('output[aria-label="Estimated monthly cost"]')?.textContent).toMatch(/^\$/);
  expect(button(copy.sidebar.deploy)?.disabled).toBe(true);
  await act(async () => approval().click());
  expect(api.config.awsRelease?.compose?.confirmed).toBe(true);
  expect(button(copy.sidebar.deploy)?.disabled).toBe(false);
  await click(copy.sidebar.deploy);
  expect(api.startDeployment).toHaveBeenCalledOnce();
});

it.each(["deploy", "settings", "existing"])("enables public HTTPS on a saved AWS stack through Review in %s mode", async (mode) => {
  const editing = mode === "settings";
  const existing = mode === "existing";
  if (existing) api.search = "projectId=project-1&step=routing&service=web";
  if (editing) api.search = "projectId=project-1&mode=config";
  api.slug = encodeProjectSlug("project-1");
  api.config = {
    ...api.config, projectId: "project-1", savedDraft: !existing, projectType: "services", serviceDeploymentMode: "services",
    activeAwsRoutes: existing ? [] : undefined,
    services: [
      { ...service, name: "web", image: "acme/web:1", ports: ["127.0.0.1:3090:3000"] },
      { ...service, name: "worker", image: "acme/worker:1" },
      { ...service, name: "migrate", image: "acme/task:1" },
      { ...service, name: "db", image: "postgres:16" },
      { ...service, name: "cache", image: "redis:7" },
    ],
    deployTarget: "aws", awsRelease: { kind: "compose", credentialId: "other", region: "us-east-1",
      compose: { confirmed: false, services: {
        web: { target: "fargate" }, worker: { target: "fargate" }, migrate: { target: "job" },
        db: { target: "postgres" }, cache: { target: "valkey" },
      } } },
  };
  api.initializeFromProject.mockResolvedValue({ success: true, savedTarget: "aws" });
  api.updateConfig.mockImplementation(patch => {
    api.config = { ...api.config, ...(typeof patch === "function" ? patch(api.config) : patch) };
    root.render(<DeployRepository />);
  });
  await renderPage();
  expect(api.initializeFromProject).toHaveBeenCalledOnce();
  expect(api.initializeFromRepo).not.toHaveBeenCalled();
  if (!existing) {
    if (!editing) await click(next);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Run mode for web"]')?.disabled).toBe(false);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Capacity for db"]')?.disabled).toBe(false);
    await click(next);
  }
  const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Public HTTPS route for web"]')!;
  expect(toggle.disabled).toBe(false);
  expect(container.querySelectorAll('button[aria-label^="Public HTTPS route"]')).toHaveLength(2);
  expect(container.querySelector('section[aria-label="Internal services"]')?.textContent).toContain("Managed PostgreSQL");
  await act(async () => toggle.click());
  expect(api.config.awsRelease?.compose?.services.web).toMatchObject({ path: "/", port: 3000 });
  if (editing) expect(container.textContent).toContain("connect a custom domain when you deploy");
  else expect(container.querySelector<HTMLInputElement>('input[value="included"]')?.checked).toBe(true);
  expect(!!container.querySelector('a[href="/projects/project-1/domains"]')).toBe(existing);
  await click(next);
  await click(next);
  const action = editing ? copy.sidebar.saveChanges : copy.sidebar.deploy;
  expect(button(action)?.disabled).toBe(true);
  const sidebar = button(action)!.closest("aside")!;
  expect(sidebar.textContent).toContain(editing ? "Saving keeps this project in draft" : existing ? "I approve updates" : "I approve resource creation");
  if (!existing) await click("Compare server costs");
  expect(button("Choose a server")).toBeUndefined();
  await act(async () => sidebar.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
  expect(button(action)?.disabled).toBe(false);
  await click(action);
  expect(api.startDeployment).toHaveBeenCalledOnce();
  if (editing) expect(api.startDeployment).toHaveBeenCalledWith({ saveConfigOnly: true });
});

it("reviews changes to the capacity of existing ECS services without moving storage or placement", async () => {
  api.config = {
    ...api.config, projectId: "project-1", projectType: "services", serviceDeploymentMode: "services",
    services: [{ ...service, name: "worker", image: "acme/worker:1" }, { ...service, name: "db", image: "mysql:8" }],
    deployTarget: "aws", awsRelease: { kind: "compose", credentialId: "other", region: "us-east-1",
      compose: { confirmed: true, services: { worker: { target: "fargate" }, db: { target: "mysql" } } } },
  };
  api.search = "projectId=project-1&mode=config";
  api.initializeFromProject.mockResolvedValue({ success: true, savedTarget: true });
  api.updateConfig.mockImplementation(patch => {
    api.config = { ...api.config, ...(typeof patch === "function" ? patch(api.config) : patch) };
    root.render(<DeployRepository />);
  });
  await renderPage();
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Run mode for worker"]')?.disabled).toBe(true);
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Capacity for db"]')?.disabled).toBe(true);
  const database = container.querySelector('fieldset[aria-label="AWS · db"]')!;
  expect(database.querySelector<HTMLInputElement>('input[type="number"]')?.disabled).toBe(true);
  expect(database.textContent).not.toContain("Recommended");
  await act(async () => database.querySelector<HTMLButtonElement>('button[aria-label="Compare database capacity for db"]')!.click());
  expect(database.querySelector('[role="tooltip"]')?.textContent).toContain("steady workloads");
  await chooseAwsField("CPU for worker", "1 vCPU");
  expect(api.config.awsRelease?.compose?.confirmed).toBe(false);
  await click(next);
  expect(container.textContent).toContain("Turn on public HTTPS");
  expect(container.querySelector('button[aria-label="Public HTTPS route for db"]')).toBeNull();
  const publish = container.querySelector<HTMLButtonElement>('button[aria-label="Public HTTPS route for worker"]')!;
  await act(async () => publish.click());
  expect(api.config.awsRelease?.compose?.services.worker.path).toBe("/");
  const fields = container.querySelector('section[aria-label="worker"]')!.querySelectorAll("input");
  expect(fields.length).toBeGreaterThanOrEqual(3);
  expect([...fields].every(field => !field.disabled)).toBe(true);
  await act(async () => publish.click());
  expect(api.config.awsRelease?.compose?.services.worker.path).toBeUndefined();
  await click(next);
  await click(next);
  expect(container.textContent).not.toContain("Compare server costs");
  expect(button(copy.sidebar.saveChanges)?.disabled).toBe(true);
  expect(button(copy.sidebar.saveChanges)?.closest("aside")?.textContent).toContain("I approve updates in Second AWS account");
  const consent = container.querySelector<HTMLButtonElement>('button[role="checkbox"]:not([disabled])')!;
  await act(async () => consent.click());
  expect(button(copy.sidebar.saveChanges)?.disabled).toBe(false);
  await click(copy.sidebar.saveChanges);
  expect(api.startDeployment).toHaveBeenCalledExactlyOnceWith({ saveConfigOnly: true });
});

it("keeps image-only workers private through Routing without requiring a public domain or build machine", async () => {
  api.config = { ...api.config, projectType: "services", serviceDeploymentMode: "services", uploadSessionId: "upload-1",
    services: [
      { ...service, name: "worker", image: "acme/worker:1", advanced: { resources: { cpuCores: 5 } } },
      { ...service, name: "db", image: "mysql:8" },
    ] };
  await openAwsStack();
  expect(button(next)?.disabled).toBe(true);
  expect(container.textContent).toContain("worker exceeds");
  await chooseAwsField("CPU for worker", "4 vCPU");
  expect(api.config.awsRelease?.compose?.services.worker).toMatchObject({ cpu: 4096, memory: 8192 });
  expect(button(next)?.disabled).toBe(false);
  await chooseAwsField("Service type for db", "Connect existing");
  expect(button(next)?.disabled).toBe(true);
  const endpoint = container.querySelector<HTMLInputElement>('input[placeholder="db.example.com"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(endpoint, "db.internal.example.org");
    endpoint.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(baseDictionary.importProject.routingSection.title);
  expect(container.querySelector('button[aria-label="Public HTTPS route for worker"]')?.getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector('button[aria-label="Public HTTPS route for db"]')).toBeNull();
  await click(next);
  await click(next);
  expect(button(copy.sidebar.deploy)?.disabled).toBe(true);
  expect(container.textContent).not.toContain("Application Load Balancer");
  expect(container.querySelector('input[value="included"]')).toBeNull();
  expect(container.textContent).not.toContain("Monthly requests");
  expect(container.textContent).toContain("db · external");
  await click("Topology");
  expect(container.textContent).toContain("Private stack");
  expect(container.textContent).not.toContain("Application Load Balancer");
});

it("routes a second AWS service by domain and clears the binding when returning to a shared path", async () => {
  api.config = { ...api.config, gitProvider: "github", projectType: "services", serviceDeploymentMode: "services", services: [
    { ...service, name: "web", build: ".", ports: ["8080:3000"] },
    { ...service, name: "api", build: "./api", expose: ["4000"] },
  ] };
  await openAwsStack();
  await click(next);
  const expose = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Public HTTPS route for ${name}"]`)!;
  await act(async () => expose("web").click());
  await act(async () => expose("api").click());
  const choices = () => api.config.awsRelease!.compose!.services;
  expect(choices().api).toMatchObject({ path: "/api", port: 4000 });
  await click("Custom domain");
  expect(button(next)?.disabled).toBe(true);
  const card = container.querySelector('section[aria-label="api"]')!;
  const details = card.querySelector("details")!;
  expect(details.open).toBe(true);
  await act(async () => details.querySelector("summary")!.click());
  expect(details.open).toBe(false);
  expect(choices().api.path).toBe("/");
  await act(async () => details.querySelector("summary")!.click());
  expect(card.querySelector('input[value="included"]')).toBeNull();
  await act(async () => card.querySelector<HTMLInputElement>('input[value="manual"]')!.click());
  const input = card.querySelector<HTMLInputElement>('input[placeholder="app.example.com"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "api.example.com");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(choices().api).toMatchObject({ path: "/", hostnames: ["api.example.com"], port: 4000 });
  expect(button(next)?.disabled).toBe(false);
  await click("Shared path");
  expect(choices().api).toMatchObject({ path: "/api", port: 4000 });
  expect(choices().api.hostnames).toBeUndefined();
  expect(api.config.composeDomainDrafts?.api).toBeUndefined();
  await act(async () => expose("web").click());
  expect(button(next)?.disabled).toBe(true);
  expect(container.textContent).toContain("Choose a public service for the root path");
  await act(async () => expose("api").click());
  expect(button(next)?.disabled).toBe(false);
});

it("edits server routes in the shared Routing step and prevents duplicate service domains", async () => {
  api.serverCount = 1;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, projectName: "shop", projectType: "services", serviceDeploymentMode: "services",
    deployTarget: "server", serverId: "0",
    services: [
      { ...service, name: "web", image: "nginx", ports: ["8080:80"], exposed: true, domain: "shop" },
      { ...service, name: "api", image: "acme/api", ports: ["9000:4000"], domain: "shop" },
      { ...service, name: "jobs", image: "acme/worker" },
    ] };
  api.updateConfig.mockImplementation(patch => {
    api.config = { ...api.config, ...(typeof patch === "function" ? patch(api.config) : patch) };
    root.render(<DeployRepository />);
  });
  await renderPage();
  await click(next);
  const cards = [...container.querySelectorAll("section[aria-labelledby]")].filter(item => item.querySelector("h4"));
  expect(cards.map(item => item.querySelector("h4")?.textContent)).toEqual(["web", "api", "jobs"]);
  expect(cards[1].parentElement).toBe(cards[0].parentElement);
  const toggle = cards[0].querySelector<HTMLButtonElement>("button[aria-expanded=false]:not([aria-haspopup])")!;
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(cards[1].querySelector("button[aria-expanded=true]")).toBeNull();
  await click(next);
  const card = (name: string) => container.querySelector(`section[aria-label="${name}"]`)!;
  const intro = card("api").parentElement!.querySelector("header")!;
  expect(intro.querySelector("h2")?.textContent).toBe(baseDictionary.importProject.routingSection.title);
  expect(intro.textContent).toContain(baseDictionary.importProject.composeServices.main.infoBold);
  expect(card("jobs").querySelector('button[role="switch"]')).toBeNull();
  const expose = card("api").querySelector<HTMLButtonElement>('button[role="switch"]')!;
  await act(async () => expose.click());
  expect(api.config.services[1].exposed).toBe(true);
  expect(button(next)?.disabled).toBe(true);
  expect(container.textContent).toContain("shop.example.test");
  expect(card("api").querySelector('button[aria-label="Add domain"]')).not.toBeNull();
  await act(async () => expose.click());
  expect(button(next)?.disabled).toBe(false);
  await click(next);
  expect(container.querySelector("h1")?.textContent).toBe(copy.checklist.environment);
  expect(api.config.services[0]).toMatchObject({ name: "web", exposed: true, domain: "shop" });
  expect(container.textContent).not.toContain(copy.checklist.title);
  await click(next);
  const summary = container.querySelector(`section[aria-label="${copy.buildSummary.title}"]`)!;
  const checklist = container.querySelector(`section[aria-label="${copy.checklist.title}"]`)!;
  expect(summary.textContent).toContain("3 total · 1 exposed");
  expect(checklist.parentElement).toBe(summary.parentElement);
  expect(checklist.closest("aside, [hidden]")).toBeNull();
  expect(checklist.textContent).toContain("1 of 2 exposed");
  expect(checklist.textContent?.match(/shop\.example\.test/g)).toHaveLength(1);
  expect(container.querySelector("aside")?.textContent).not.toContain(copy.checklist.title);
});

it("keeps the server checklist in the main column across views and counts only enabled routes", async () => {
  api.serverCount = 1;
  api.initializeFromRepo.mockResolvedValue({ success: true });
  api.config = { ...api.config, projectType: "services", serviceDeploymentMode: "services",
    deployTarget: "server", serverId: "0",
    services: [
      { ...service, name: "web", build: ".", ports: ["127.0.0.1:3090:3000"] },
      { ...service, name: "worker", build: "." },
      { ...service, name: "cache", image: "redis" },
    ] };
  await renderPage();
  for (let step = 0; step < 4; step++) await click(next);
  const checkReview = () => {
    const checks = container.querySelectorAll(`section[aria-label="${copy.checklist.title}"]`);
    expect(checks).toHaveLength(1);
    expect(checks[0].closest("aside, [hidden]")).toBeNull();
    expect(checks[0].textContent).toContain("1 can be exposed");
    expect(checks[0].textContent).toContain("2 to build");
    expect(container.querySelector(`section[aria-label="${copy.buildSummary.title}"]`)?.textContent)
      .toContain("3 total · 0 exposed");
  };
  checkReview();
  await click(copy.setup.full);
  checkReview();
});
