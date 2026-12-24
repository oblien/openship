// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { ModalProvider } from "@/context/ModalContext";
import { baseDictionary } from "@/i18n";
import type { Service, ServiceContainer } from "@/lib/api/services";
import { projectsApi } from "@/lib/api/projects";
import { ServicesTab } from "./ServicesTab";

const mocks = vi.hoisted(() => ({
  containers: vi.fn(),
  refresh: vi.fn(),
  loadRuntimeRoles: vi.fn(),
  push: vi.fn(),
  toast: vi.fn(),
  terminalMount: vi.fn(),
  terminalUnmount: vi.fn(),
  terminalConnected: undefined as (() => void) | undefined,
  context: {
    id: "project-a",
    slug: ["services"],
    projectData: {
      name: "Stack",
      slug: "stack",
      projectType: "services",
      activeDeploymentId: "deployment-a",
      awsRelease: undefined as import("@repo/core").AwsReleaseDestination | undefined,
      deployTarget: "server",
      framework: "nextjs",
      runtimeMode: "bare",
    },
    servicesData: { services: [] as Service[], isLoading: false, error: null },
  },
}));
vi.mock("@/context/ProjectSettingsContext", () => ({
  useProjectSettings: () => ({ ...mocks.context, refreshServices: mocks.refresh }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock("@/context/PlatformContext", () => ({
  usePlatform: () => ({ baseDomain: "example.test" }),
}));
vi.mock("@/components/theme-provider", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("@/hooks/useLocalhostForward", () => ({
  useLocalhostForward: () => ({ canForward: false }),
}));
vi.mock("@/hooks/useCloudDeployPricing", () => ({ useCloudDeployPricing: () => () => false }));
vi.mock("@/components/terminal/ServiceTerminal", () => ({
  ServiceTerminal: ({ serviceId, onConnected }: { serviceId: string; onConnected?: () => void }) => {
    mocks.terminalConnected = onConnected;
    useEffect(() => {
      mocks.terminalMount(serviceId);
      return () => { mocks.terminalUnmount(serviceId); };
    }, [serviceId]);
    return <div>Interactive shell</div>;
  },
}));
vi.mock("./services/AddServiceModal", () => ({ AddServiceModal: () => null }));
vi.mock("./services/ProjectApplicationPanel", () => ({ ProjectApplicationPanel: () => <div>Application environment</div> }));
vi.mock("@/components/services/RuntimeRoles", () => ({ RuntimeRolesCard: () => null }));
vi.mock("@/lib/api/project-runtime", () => ({ loadRuntimeRoles: mocks.loadRuntimeRoles }));
vi.mock("./services/LinkedAppsCard", () => ({ LinkedAppsCard: () => null }));
vi.mock("./services/ServiceSettingsForm", () => ({ ServiceSettingsForm: () => null }));
vi.mock("./UseInProjectModal", () => ({ UseInProjectModal: () => null }));
vi.mock("./UsedByCard", () => ({ UsedByCard: () => null }));
vi.mock("@/lib/api/services", async (original) => {
  const actual = await original<typeof import("@/lib/api/services")>();
  return {
    ...actual,
    servicesApi: {
      ...actual.servicesApi,
      containers: mocks.containers,
      getEnv: async () => ({ success: true, vars: [] }),
    },
  };
});

const service: Service = {
  id: "service-a",
  name: "api",
  kind: "compose",
  enabled: true,
  image: "example/api:current",
  build: null,
  ports: [],
  volumes: [],
  dockerfile: null,
  buildArgs: null,
  dependsOn: [],
  environment: null,
  command: null,
  restart: null,
  exposed: false,
  exposedPort: null,
  domain: null,
  customDomain: null,
  domainType: null,
  sortOrder: 0,
};
type ContainerResponse = { success: boolean; containers: ServiceContainer[] };
const detail = baseDictionary.projectDetail.services.detail;
const labels = baseDictionary.projects.services;
const connection = baseDictionary.projectDetail.services.connection;
const unavailable = baseDictionary.projects.serviceStatus.unknown;
const retryStatus = baseDictionary.issues.connectivity.retryStatus;
const checking = "Checking…";
let host: HTMLDivElement;
let root: Root;

function deferred() {
  let resolve!: (value: ContainerResponse) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ContainerResponse>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function response(
  status: string,
  containerId: string | null = "container-a",
  serviceId = service.id,
): ContainerResponse {
  return {
    success: true,
    containers: [
      {
        serviceId,
        serviceName: service.name,
        containerId,
        status,
        ip: null,
        hostPort: null,
        imageRef: service.image,
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.containers.mockReset();
  mocks.terminalConnected = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.context.id = "project-a";
  mocks.context.slug = ["services"];
  mocks.context.projectData.framework = "nextjs";
  mocks.context.projectData.awsRelease = undefined;
  mocks.context.servicesData.services = [service];
  mocks.refresh.mockResolvedValue(undefined);
  mocks.loadRuntimeRoles.mockResolvedValue({ data: { deploymentId: "deployment-a", roles: [], error: null } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render(view: "list" | "detail" | "application" = "list", tab = "overview") {
  mocks.context.slug =
    view === "list" ? ["services"] : view === "application" ? ["services", "application", tab === "overview" ? "env" : tab] : ["services", mocks.context.servicesData.services[0]!.id, tab];
  await act(async () =>
    root.render(
      <I18nProvider>
        <ModalProvider>
          <ServicesTab />
        </ModalProvider>
      </I18nProvider>,
    ),
  );
}
function button(label: string) {
  return [...host.querySelectorAll("button")].find(
    (element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === label,
  );
}
async function click(label: string) {
  const element = button(label);
  expect(element, `button ${label}`).toBeDefined();
  await act(async () => element!.click());
}

describe("service runtime status", () => {
  it("opens managed service details, inspects the selected AWS resource and keeps Docker actions out", async () => {
    mocks.context.projectData.awsRelease = {
      kind: "compose", region: "us-east-1", credentialId: "aws",
      compose: { confirmed: true, services: { api: { target: "fargate" }, db: { target: "postgres" } } },
    };
    const db = { ...service, id: "db-1", name: "db" };
    mocks.context.servicesData.services = [service, db];
    const inspect = vi.spyOn(projectsApi, "deliveryTopology").mockResolvedValue({
      nodes: [
        { id: "service:db", name: "db", service: "rds", state: "configured", column: 4, description: "postgres.internal" },
        { id: "service:api", name: "api", service: "ecs", state: "configured", column: 3, description: "Fargate · 1/1 running" },
      ], routes: [], warnings: [],
    });
    await render();
    expect(host.querySelector('[aria-label="Inspect api"]')?.getAttribute("href")).toBe("/projects/project-a/services/service-a");
    await render("detail");
    for (const tab of ["env", "logs", "domains"])
      expect(host.querySelector(`a[href$="/service-a/${tab}"]`)).not.toBeNull();
    expect(inspect).not.toHaveBeenCalled();
    await click("Inspect live");
    expect(inspect).toHaveBeenCalledWith("project-a");
    expect(host.textContent).toContain("1/1 running");
    expect(host.textContent).not.toContain("postgres.internal");
    await render("detail", "domains");
    expect(host.querySelector('a[href*="domains?edit=routing"]')?.getAttribute("href")).toContain("service=api");
    mocks.context.servicesData.services = [db, service];
    await render("detail", "logs");
    expect(host.querySelector('a[href$="/logs"], a[href$="/env"], a[href$="/domains"]')).toBeNull();
    await click("Inspect live");
    expect(host.textContent).toContain("postgres.internal");
    expect(mocks.containers).not.toHaveBeenCalled();
    expect(mocks.terminalMount).not.toHaveBeenCalled();
  });

  it("keeps the app environment shortcut usable when runtime status cannot be read", async () => {
    mocks.context.servicesData.services = [];
    mocks.containers.mockRejectedValueOnce(new Error("Runtime unavailable"));
    await render();
    expect(host.querySelector('a[href="/projects/project-a/services/application"]')).not.toBeNull();
    await render("application");
    expect(host.textContent).toContain("Application environment");
  });

  it("opens the app editor without waiting for container inspection", async () => {
    mocks.context.servicesData.services = [];
    mocks.containers.mockReturnValueOnce(deferred().promise);
    await render("application");
    expect(host.textContent).toContain("Application environment");
  });

  it.each(["docker-compose", "monorepo"])("does not create a duplicate application for %s", async framework => {
    mocks.context.projectData.framework = framework === "monorepo" ? "node" : framework;
    mocks.context.servicesData.services = [{ ...service, kind: framework === "monorepo" ? "monorepo" : "compose" }];
    mocks.containers.mockResolvedValueOnce(response("running"));
    await render("application");
    expect(host.textContent).not.toContain("Application environment");
    expect(host.querySelector('a[href="/projects/project-a/services/application"]')).toBeNull();
  });

  it("keeps one primary entry and its URL when a database materializes an app row", async () => {
    mocks.context.servicesData.services = [];
    mocks.containers.mockResolvedValue({success:true,containers:[]});
    await render();
    expect(host.querySelectorAll('ul > li')).toHaveLength(1);
    const href = host.querySelector('ul a')!.getAttribute('href');
    expect(href).toBe('/projects/project-a/services/application');
    mocks.context.servicesData.services = [
      {...service,id:'materialized',name:'Stack',kind:'monorepo',sortOrder:-1,applicationMode:'project'}, service,
    ];
    await render();
    expect(host.querySelectorAll('ul > li')).toHaveLength(2);
    expect(host.querySelectorAll(`a[href="${href}"]`)).toHaveLength(1);
    expect(host.querySelector('a[href="/projects/project-a/services/materialized"]')).toBeNull();
    await render('application');
    expect(host.textContent).toContain('Application environment');
    mocks.context.servicesData.services = [mocks.context.servicesData.services[0]];
    await render();
    expect(host.querySelectorAll('ul > li')).toHaveLength(1);
    expect(host.querySelector(`a[href="${href}"]`)).not.toBeNull();
  });

  it("opens existing service overrides at the stable application address", async () => {
    mocks.context.servicesData.services = [{...service,kind:'monorepo',applicationMode:'service'}];
    mocks.containers.mockResolvedValue(response('running'));
    await render('application', 'settings');
    expect(host.textContent).not.toContain('Application environment');
    expect(host.querySelector('a[href="/projects/project-a/services/application/env"]')).not.toBeNull();
  });

  it("checks the list initially and preserves a confirmed status during refresh", async () => {
    const first = deferred();
    mocks.containers.mockReturnValueOnce(first.promise);
    await render();
    expect(host.textContent).toContain(checking);
    expect(host.textContent).not.toContain("Stopped");

    await act(async () => first.resolve(response("running")));
    expect(host.textContent).toContain("Running");
    expect(host.textContent).not.toContain(checking);

    const next = deferred();
    mocks.containers.mockReturnValueOnce(next.promise);
    await click(labels.refresh);
    expect(mocks.loadRuntimeRoles).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("Running");
    expect(host.textContent).not.toContain(checking);
    await act(async () => next.resolve(response("stopped")));
    expect(host.textContent).toContain("Stopped");
    expect(host.textContent).not.toContain("Running");
  });

  it("waits for confirmed stopped state before offering Start in service settings", async () => {
    const pending = deferred();
    mocks.containers.mockReturnValueOnce(pending.promise);
    await render("detail", "settings");
    expect(host.textContent).toContain(checking);
    expect(host.textContent).not.toContain("Stopped");
    expect(button(detail.start)).toBeUndefined();

    await act(async () => pending.resolve(response("stopped", null)));
    expect(button(detail.start)?.disabled).toBe(false);
    const badge = [...host.querySelectorAll("span")].find(
      (element) => element.textContent?.trim() === "Stopped",
    );
    expect(badge?.className).toContain("text-muted-foreground");
    expect(badge?.className).not.toContain("text-danger");
  });

  it("checks before telling a user to start the service for a shell", async () => {
    const pending = deferred();
    mocks.containers.mockReturnValueOnce(pending.promise);
    await render("detail", "terminal");
    expect(host.textContent).toContain(checking);
    expect(host.textContent).not.toContain(detail.startShellHint);
    await act(async () => pending.resolve(response("running")));
    expect(host.textContent).toContain("Interactive shell");
  });

  it.each(["list", "detail"] as const)(
    "shows an unknown status and retry after a failed check in the %s",
    async (view) => {
      const failed = deferred();
      mocks.containers.mockReturnValueOnce(failed.promise);
      await render(view);
      await act(async () => failed.reject(new Error("Status check timed out")));
      expect(host.textContent).toContain(unavailable);
      expect(host.textContent).toContain("Status check timed out");
      expect(host.textContent).not.toContain("Stopped");
      expect(host.textContent).not.toContain(checking);

      const retry = deferred();
      mocks.containers.mockReturnValueOnce(retry.promise);
      expect(host.querySelector("details")?.open).toBe(false);
      await click(retryStatus);
      expect(host.textContent).toContain(checking);
      await act(async () => retry.resolve(response("running")));
      expect(host.textContent).toContain("Running");
      expect(host.textContent).not.toContain("Status check timed out");
    },
  );

  it("does not claim stopped or offer Start when the API returns success false", async () => {
    mocks.containers.mockResolvedValueOnce({ success: false, containers: [] });
    await render("detail", "settings");
    expect(host.textContent).toContain(unavailable);
    expect(host.textContent).toContain(labels.failedLoad);
    expect(host.textContent).not.toContain("Stopped");
    expect(button(detail.start)).toBeUndefined();
  });

  it("keeps omitted runtime results unknown while recognizing a disabled service", async () => {
    mocks.context.servicesData.services = [
      service,
      { ...service, id: "disabled", name: "disabled-worker", enabled: false },
    ];
    mocks.containers.mockResolvedValueOnce({ success: true, containers: [] });
    await render();
    expect(host.textContent).toContain(unavailable);
    expect(host.textContent).toContain("Disabled");
    expect(host.textContent).not.toContain("Stopped");
    expect(host.textContent).not.toContain(checking);
  });

  it("does not let an older check overwrite the newest runtime result", async () => {
    const older = deferred();
    const newer = deferred();
    mocks.containers.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await render();
    await click(labels.refresh);
    await act(async () => newer.resolve(response("running")));
    expect(host.textContent).toContain("Running");
    await act(async () => older.resolve(response("stopped")));
    expect(host.textContent).toContain("Running");
    expect(host.textContent).not.toContain("Stopped");
  });

  it.each(["checking", "unknown"])("allows a terminal attempt while status is %s", async (status) => {
    const pending = deferred();
    mocks.containers.mockReturnValueOnce(pending.promise);
    await render("detail", "terminal");
    if (status === "unknown") await act(async () => pending.resolve(response("unknown")));
    expect(host.textContent).toContain(status === "unknown" ? connection.statusHint : connection.checkingHint);
    expect(host.textContent).not.toContain(detail.startShellHint);
    await click(connection.openTerminal);
    expect(mocks.terminalMount).toHaveBeenCalledExactlyOnceWith(service.id);
    expect(host.textContent).toContain("Interactive shell");
    expect(button(detail.start)).toBeUndefined();
  });

  it("keeps an active terminal mounted through unknown and failed status reads", async () => {
    mocks.containers.mockResolvedValueOnce(response("running"));
    await render("detail", "terminal");
    const shell = [...host.querySelectorAll("div")].find((node) => node.textContent === "Interactive shell");

    const pending = deferred();
    mocks.containers.mockReturnValueOnce(pending.promise);
    await click(labels.refresh);
    expect(shell?.isConnected).toBe(true);
    await act(async () => pending.resolve(response("unknown")));
    expect(host.textContent).toContain(unavailable);
    expect(shell?.isConnected).toBe(true);

    mocks.containers.mockRejectedValueOnce(new Error("Read timed out"));
    await click(labels.refresh);
    expect(shell?.isConnected).toBe(true);
    expect(mocks.terminalMount).toHaveBeenCalledOnce();
    expect(mocks.terminalUnmount).not.toHaveBeenCalled();

    mocks.containers.mockResolvedValueOnce(response("stopped"));
    await click(labels.refresh);
    expect(shell?.isConnected).toBe(false);
    expect(mocks.terminalUnmount).toHaveBeenCalledOnce();
    expect(host.textContent).toContain(connection.stoppedTitle);
    expect(button(connection.openTerminal)).toBeUndefined();

    // A later unavailable check must not reopen the stopped session automatically.
    mocks.containers.mockResolvedValueOnce(response("unknown"));
    await click(labels.refresh);
    expect(mocks.terminalMount).toHaveBeenCalledOnce();
    expect(button(connection.openTerminal)).toBeDefined();
  });

  it("retains container identity after a failed read without claiming it is running", async () => {
    mocks.containers.mockResolvedValueOnce(response("running", "known-container-id"));
    await render("detail");
    expect(host.textContent).toContain("known-container-id");
    mocks.containers.mockRejectedValueOnce(new Error("Connection interrupted"));
    await click(labels.refresh);
    expect(host.textContent).toContain("known-container-id");
    expect(host.textContent).toContain(unavailable);
    expect(host.textContent).not.toContain("Running");
  });

  it("does not carry a terminal attempt to another project", async () => {
    mocks.containers.mockResolvedValueOnce(response("running"));
    await render("detail", "terminal");
    mocks.context.id = "project-b";
    mocks.containers.mockResolvedValueOnce(response("unknown"));
    await render("detail", "terminal");
    expect(mocks.terminalUnmount).toHaveBeenCalledOnce();
    expect(mocks.terminalMount).toHaveBeenCalledOnce();
    expect(host.textContent).not.toContain("Interactive shell");
  });

  it("refreshes canonical service status after a manual terminal connection succeeds", async () => {
    mocks.containers.mockResolvedValueOnce(response("unknown"));
    await render("detail", "terminal");
    await click(connection.openTerminal);
    const next = deferred();
    mocks.containers.mockReturnValueOnce(next.promise);
    await act(async () => mocks.terminalConnected?.());
    expect(mocks.containers).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain(checking);
    expect(host.textContent).not.toContain("Running");
    await act(async () => next.resolve(response("running")));
    expect(host.textContent).toContain("Running");
    expect(mocks.terminalMount).toHaveBeenCalledOnce();
    expect(mocks.terminalUnmount).not.toHaveBeenCalled();
  });

  it("ignores a previous project's response after switching projects", async () => {
    const previous = deferred();
    const current = deferred();
    mocks.containers.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    await render("detail");
    mocks.context.id = "project-b";
    mocks.context.servicesData.services = [{ ...service, id: "service-b" }];
    await render("detail");
    await act(async () => current.resolve(response("running", "container-b", "service-b")));
    expect(host.textContent).toContain("Running");
    await act(async () => previous.resolve(response("stopped")));
    expect(host.textContent).toContain("Running");
    expect(host.textContent).not.toContain("Stopped");
  });
});
