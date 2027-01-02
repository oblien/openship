// @vitest-environment happy-dom

import { act } from "react";
import { pendingWorkerChange } from "./worker-changes";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { baseDictionary } from "@/i18n";
import { DeploymentContext } from "@/context/DeploymentContext";
import {
  deploymentDestinationReady,
  workerDestinationDefaults,
} from "@/app/(dashboard)/(deployment)/deploy/[slug]/components/DeploymentDestinationPicker";
import Sidebar from "@/app/(dashboard)/(deployment)/deploy/[slug]/components/Sidebar";
import ProjectSettings from "@/components/import-project/ProjectSettings";
import BuildSettings from "@/components/import-project/BuildSettings";
import type { PrepareProjectResponse } from "@/lib/api/deploy";
import { DEFAULT_CONFIG, type DeploymentContextType } from "./types";
import { useDeploymentConfig } from "./useDeploymentConfig";
import { useDeploymentBuild } from "./useDeploymentBuild";
import { updateHostingRoutes } from "@/lib/deployment-dns";
import { awsComposePlacementLocked, composePort, updateAwsComposeService } from "./aws/compose";
import { ApiError } from "@/lib/api/client";
import { CloudDeployPlanModal } from "@/components/billing/CloudDeployPlanModal";
import DnsRecordsModal from "@/components/domains/DnsRecordsModal";
import { BuildServiceInput } from "@repo/contracts";
import { Value } from "@sinclair/typebox/value";

const api = vi.hoisted(() => ({
  prepare: vi.fn(),
  folderScan: vi.fn(),
  getInfo: vi.fn(),
  getEnv: vi.fn(),
  mergeEnv: vi.fn(),
  listServices: vi.fn(),
  syncServices: vi.fn(),
  saveComposeSettings: vi.fn(),
  mergeServiceEnv: vi.fn(),
  setOptions: vi.fn(),
  setBranch: vi.fn(),
  getBranchPage: vi.fn(),
  ensure: vi.fn(),
  buildAccess: vi.fn(),
  showToast: vi.fn(),
  showModal: vi.fn(),
  hideModal: vi.fn(),
  push: vi.fn(),
  buildRedeploy: vi.fn(),
  selfHosted: true,
  query: "mode=config",
}));

vi.mock("@/lib/api", () => ({
  deployApi: {
    prepare: api.prepare,
    buildAccess: api.buildAccess,
    buildRedeploy: api.buildRedeploy,
  },
  projectsApi: {
    getInfo: api.getInfo,
    getEnv: api.getEnv,
    mergeEnv: api.mergeEnv,
    setOptions: api.setOptions,
    setBranch: api.setBranch,
    ensure: api.ensure,
  },
  servicesApi: {
    list: api.listServices,
    sync: api.syncServices,
    saveComposeSettings: api.saveComposeSettings,
    mergeEnv: api.mergeServiceEnv,
  },
  serviceKind: (service: { kind?: string }) => service.kind ?? "compose",
  systemApi: { listServers: async () => [] },
  githubApi: {},
  getApiErrorMessage: (error: Error) => error.message,
}));
vi.mock("@/lib/api/folder", () => ({ folderApi: { scan: api.folderScan } }));
vi.mock("@/lib/api/system", () => ({ systemApi: { listServerDestinations: async () => ({ servers: [] }) } }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/lib/api/settings", () => ({ settingsApi: { get: async () => ({}) } }));
vi.mock("@/lib/api/projects", () => ({ projectsApi: { getBranchPage: api.getBranchPage } }));
vi.mock("@/lib/api/github", () => ({ githubApi: { listBranches: api.getBranchPage } }));
vi.mock("@/lib/api/git", () => ({ gitApi: () => ({ listBranches: api.getBranchPage }) }));
vi.mock("@/context/CloudContext", () => ({
  useDefaultDomainType: () => "custom",
  useCloud: () => ({ requireCloud: async () => true }),
}));
vi.mock("@/context/PlatformContext", () => ({
  usePlatform: () => ({ selfHosted: api.selfHosted, baseDomain: "example.test" }),
  canUseCloudConnection: () => api.selfHosted,
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: api.showToast }) }));
vi.mock("@/context/ModalContext", () => ({
  useModal: () => ({ showModal: api.showModal, hideModal: api.hideModal }),
}));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: baseDictionary }),
  interpolate: (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? key),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: api.push }),
  useSearchParams: () => new URLSearchParams(api.query),
}));
vi.mock("@/context/GitContext", () => ({ useGit: () => ({ icon: "github", definition: { id: "github", webBaseUrl: "https://github.com" } }) }));
vi.mock("@/components/github/ServerGitHubConnect", () => ({
  useServerGitHubConnectModal: () => vi.fn(),
}));
vi.mock("@/hooks/useSSEConnection", () => ({
  useBuildStream: () => ({ isConnected: true, connect: vi.fn(), disconnect: vi.fn() }),
}));
vi.mock("@/hooks/useLocalDeployGate", () => ({ useLocalDeployGate: () => ({}) }));
vi.mock("@/app/(dashboard)/(deployment)/deploy/[slug]/components/CloneStrategyNudge", () => ({
  useCloneStrategyGate: () => ({}),
}));
vi.mock("@/app/(dashboard)/(deployment)/deploy/[slug]/components/DomainSettings", () => ({
  default: () => null,
}));
vi.mock("@/app/(dashboard)/(deployment)/deploy/[slug]/components/BuildSummary", () => ({
  default: () => null,
}));

const updatedAt = "2026-01-01T00:00:00.000Z";
const services = ["web", "db", "cache"].map((name) => ({
  updatedAt,
  name,
  image: `${name}:1`,
  ports: [],
  dependsOn: [],
  environment: {},
  volumes: [],
}));

function scan(
  branch: string,
  overrides: Partial<PrepareProjectResponse> = {},
): PrepareProjectResponse {
  return {
    repository: {
      name: "demo",
      full_name: "example/demo",
      owner: { login: "example" },
      private: true,
      default_branch: "main",
      selected_branch: branch,
      branches: ["main", "openship", "empty"].map((name) => ({ name })),
    },
    stack: "node",
    projectType: "app",
    category: "backend",
    packageManager: "npm",
    installCommand: "npm ci",
    buildCommand: "npm run build",
    startCommand: "node server.js",
    buildImage: "node:22",
    outputDirectory: "dist",
    rootDirectory: "app",
    productionPaths: ["dist"],
    port: 8080,
    hasServer: true,
    hasBuild: true,
    ...overrides,
  };
}

let current: ReturnType<typeof useDeploymentConfig>;
let build: ReturnType<typeof useDeploymentBuild>;
let root: Root;
let container: HTMLDivElement;

function Harness() {
  current = useDeploymentConfig();
  build = useDeploymentBuild(current.config, current.setConfig);
  return (
    <DeploymentContext.Provider
      value={
        {
          ...current,
          ...build,
        } satisfies DeploymentContextType
      }
    >
      <Sidebar
        destinationReady={deploymentDestinationReady(current.config, true, api.selfHosted)}
      />
      {current.config.projectType === "app" && <ProjectSettings />}
      {current.config.projectType === "app" && <BuildSettings />}
    </DeploymentContext.Provider>
  );
}

function button(text: string): HTMLButtonElement {
  const result = [...document.querySelectorAll("button")].find(
    (el) => el.textContent?.trim() === text,
  );
  expect(result, `button: ${text}`).toBeDefined();
  return result!;
}

async function selectBranch(branch: string) {
  await act(async () => button(current.config.branch).click());
  await act(async () => {
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (el) => el.textContent?.trim() === branch,
    );
    expect(option).toBeDefined();
    option!.click();
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  api.selfHosted = true;
  api.query = "mode=config";
  api.showModal.mockReturnValue("modal-1");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.getInfo.mockResolvedValue({
    data: {
      project: {
        id: "project-1",
        name: "My project",
        gitOwner: "example",
        gitRepo: "demo",
        gitBranch: "main",
        framework: "docker-compose",
        composePath: "infra/compose.yml",
        runtimeMode: "docker",
        buildCommand: "old build",
        startCommand: "old start",
        rootDirectory: "old-root",
        deployTarget: "server",
        serverId: "server-1",
        serverName: "Production",
      },
    },
  });
  api.getEnv.mockResolvedValue({
    data: [
      {
        id: "env-1",
        key: "TOKEN",
        value: "********",
        environment: "production",
        isSecret: true,
      },
    ],
  });
  api.listServices.mockResolvedValue({ services: services.map(service => ({ ...service, id: `svc-${service.name}` })) });
  api.syncServices.mockResolvedValue({ success: true, services });
  api.saveComposeSettings.mockResolvedValue({ success: true, services: [] });
  api.mergeServiceEnv.mockResolvedValue({ success: true });
  api.setOptions.mockResolvedValue({});
  api.setBranch.mockResolvedValue({ success: true });
  api.getBranchPage.mockResolvedValue({
    data: ["main", "openship", "empty"].map((name) => ({ name })),
    pagination: { page: 1, perPage: 100, hasMore: false },
  });
  api.ensure.mockResolvedValue({ success: true, project_id: "project-1" });
  api.buildAccess.mockResolvedValue({ success: true, deployment_id: "deployment-1" });
  api.prepare.mockImplementation(async ({ branch }: { branch: string }) => scan(branch));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
  await act(async () => {
    await current.initializeFromProject("project-1");
  });
  await act(async () => current.updateConfig({ branches: ["main", "openship", "empty"] }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("saved Cloudflare Workers", () => {
  function loadWorker(extra: Record<string, unknown>, draft = false, failed = false) {
    const release = { credentialId: "account", kind: "node", ...extra };
    api.listServices.mockResolvedValueOnce({ services: [] });
    api.getInfo.mockResolvedValueOnce({
      data: {
        project: {
          id: "worker-1",
          activeDeploymentId: draft || failed ? null : "deployed",
          ...(failed && { latestDeploymentId: "attempt", latestDeploymentStatus: "failed" }),
          ...(draft && { latestDeploymentId: null, latestDeploymentStatus: null }),
          name: "Demo",
          projectType: "app",
          framework: "cloudflare-worker",
          gitProvider: "github",
          gitOwner: "example",
          gitRepo: "demo",
          gitBranch: "main",
          hasServer: true,
          hasBuild: false,
          rootDirectory: ".",
          buildCommand: "",
          startCommand: "",
          deployTarget: "cloudflare",
          cloudflareRelease: release,
        },
      },
    });
    return release;
  }

  it.each([
    { name: "plain", extra: {} },
    { name: "environment", extra: { wranglerEnv: "staging" } },
    {
      name: "storage",
      extra: { storage: [{ kind: "KV", binding: "CACHE", target: "c".repeat(32) }] },
    },
    {
      name: "cron",
      extra: { events: { config: { triggers: { crons: ["*/5 * * * *"] } }, queues: [] } },
    },
  ])("allows settings edits without a checkout for $name", async ({ extra }) => {
    const release = loadWorker(extra);
    await act(async () => {
      expect((await current.initializeFromProject("worker-1")).success).toBe(true);
    });
    expect(api.prepare).not.toHaveBeenCalled();
    expect(current.config.cloudflareRelease).toEqual(release);
    const save = button(baseDictionary.deploy.sidebar.saveChanges);
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(api.setOptions).toHaveBeenCalledWith(
      "worker-1",
      expect.objectContaining({
        framework: "cloudflare-worker",
        startCommand: "",
        workloadType: "web",
      }),
    );
  });

  it.each([false, true])(
    "retries after Worker review with corrected selections=%s",
    async (correct) => {
      api.query = "projectId=worker-1";
      loadWorker({ reviewRequired: true }, true);
      api.prepare.mockResolvedValueOnce(
        scan("main", {
          stack: "cloudflare-worker",
          startCommand: "",
          workerPlan: {
            file: "wrangler.json",
            environments: [
              {
                environment: "staging",
                resources: [{ kind: "KV", binding: "CACHE", action: "create" }],
                invalid: [],
                unsupported: [],
                conflicts: [],
              },
            ],
          },
        }),
      );
      await act(async () => {
        await current.initializeFromRepo("example", "demo", undefined, {
          projectId: "worker-1",
          branch: "main",
        });
      });
      expect(current.config.savedDraft).toBe(true);
      expect(current.config.workerBaseline).toBeUndefined();
      expect(deploymentDestinationReady(current.config, true, true)).toBe(false);
      const storage = [{ kind: "KV" as const, binding: "CACHE", target: "b".repeat(32) }];
      await act(async () =>
        current.updateConfig({
          cloudflareRelease: {
            ...current.config.cloudflareRelease!,
            wranglerEnv: "staging",
            storage,
          },
        }),
      );
      expect(deploymentDestinationReady(current.config, true, true)).toBe(true);
      api.ensure.mockResolvedValue({ success: true, project_id: "worker-1" });
      api.buildAccess.mockRejectedValueOnce(new Error("Preflight failed"));
      await act(async () => {
        await build.startDeployment();
      });
      expect(api.ensure).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: "worker-1",
          expectDraft: true,
          cloudflareRelease: {
            credentialId: "account",
            kind: "node",
            wranglerEnv: "staging",
            storage,
          },
        }),
      );
      expect(api.buildAccess).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "worker-1" }),
      );
      expect(current.config.cloudflareRelease?.reviewRequired).toBeUndefined();
      const saved = { credentialId: "account", kind: "node", wranglerEnv: "staging", storage };
      expect(current.config.workerDraft).toEqual(saved);
      const updated = [{ ...storage[0], target: "c".repeat(32) }];
      if (correct)
        await act(async () =>
          current.updateConfig({
            cloudflareRelease: { ...current.config.cloudflareRelease!, storage: updated },
          }),
        );
      await act(async () => {
        await build.startDeployment();
      });
      const retry = api.ensure.mock.calls.at(-1)?.[0];
      if (correct)
        expect(retry).toMatchObject({
          expectDraft: true,
          expectedWorkerDraft: saved,
          cloudflareRelease: { storage: updated },
        });
      else expect(retry).not.toHaveProperty("expectDraft");
      expect(api.buildAccess).toHaveBeenCalledTimes(2);
      expect(api.buildAccess.mock.calls.at(-1)?.[0]).not.toHaveProperty("workerChange");
      expect(current.config.savedDraft).toBe(false);
      expect(current.config.workerDraft).toBeUndefined();
    },
  );

  it("keeps the existing link when changing the branch of a published Worker", async () => {
    api.query = "projectId=worker-1";
    const saved = loadWorker({
      linkedWorker: { name: "shop", version: "live", fingerprint: "a".repeat(64) },
    });
    api.prepare
      .mockResolvedValueOnce(scan("main", { stack: "cloudflare-worker", startCommand: "" }))
      .mockResolvedValueOnce(scan("feature", { stack: "cloudflare-worker", startCommand: "" }));
    await act(async () => {
      await current.initializeFromRepo("example", "demo", undefined, {
        projectId: "worker-1",
        branch: "main",
      });
    });
    await act(async () => {
      expect((await current.rescanWithBranch("feature")).success).toBe(true);
    });
    expect(current.config.workerActiveId).toBe("deployed");
    expect(current.config.cloudflareRelease).toEqual(saved);
  });

  it("reopens an unpublished linked Worker for approval after a failed build", async () => {
    api.query = "projectId=worker-1";
    const link = { name: "shop", version: "old", fingerprint: "a".repeat(64) };
    const saved = loadWorker({ linkedWorker: link }, false, true);
    api.prepare.mockResolvedValueOnce(
      scan("main", { stack: "cloudflare-worker", startCommand: "" }),
    );
    await act(async () => {
      await current.initializeFromRepo("example", "demo", undefined, {
        projectId: "worker-1",
        branch: "main",
      });
    });
    expect(current.config.savedDraft).toBe(false);
    expect(current.config.workerDraft).toEqual(saved);
    expect(current.config.workerBaseline).toBeUndefined();
    const renewed = {
      ...current.config.cloudflareRelease!,
      linkedWorker: { ...link, fingerprint: "c".repeat(64) },
    };
    await act(async () => current.updateConfig({ cloudflareRelease: renewed }));
    api.ensure.mockResolvedValueOnce({ success: true, project_id: "worker-1" });
    await act(async () => {
      await build.startDeployment();
    });
    expect(api.ensure.mock.calls[0][0]).toMatchObject({
      projectId: "worker-1",
      expectedWorkerDraft: saved,
      cloudflareRelease: renewed,
    });
    expect(api.ensure.mock.calls[0][0]).not.toHaveProperty("expectDraft");
  });

  it("separates the saved destination from the approved Worker proposal on an existing project", async () => {
    api.query = "projectId=worker-1";
    const saved = loadWorker({});
    api.prepare.mockResolvedValueOnce(
      scan("main", {
        stack: "cloudflare-worker",
        startCommand: "",
        workerPlan: {
          file: "wrangler.json",
          environments: [
            { environment: "staging", resources: [], invalid: [], unsupported: [], conflicts: [] },
          ],
        },
      }),
    );
    await act(async () => {
      await current.initializeFromRepo("example", "demo", undefined, {
        projectId: "worker-1",
        branch: "main",
      });
    });
    expect(current.config.workerBaseline).toEqual(saved);
    expect(api.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ rootDirectory: ".", projectId: "worker-1" }),
    );
    const next = { ...current.config.cloudflareRelease!, wranglerEnv: "staging" };
    await act(async () => current.updateConfig({ cloudflareRelease: next }));
    expect(deploymentDestinationReady(current.config, true, true)).toBe(false);
    await act(async () =>
      current.updateConfig({ workerApproval: pendingWorkerChange(current.config)!.key }),
    );
    expect(deploymentDestinationReady(current.config, true, true)).toBe(true);
    api.ensure.mockResolvedValueOnce({ success: true, project_id: "worker-1" });
    await act(async () => {
      await build.startDeployment();
    });
    expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ cloudflareRelease: saved }));
    expect(api.buildAccess).toHaveBeenCalledWith(
      expect.objectContaining({ workerChange: { previous: saved, next, activeId: "deployed" } }),
    );
  });

  it.each(["main", "openship"])(
    "restores the locked Git destination on %s and checks the next scan",
    async (branch) => {
      api.query = "projectId=worker-1";
      if (branch === "main") await act(async () => current.setConfig({ ...DEFAULT_CONFIG }));
      const events = { triggers: { crons: ["*/5 * * * *"] } };
      const release = loadWorker({
        wranglerEnv: "staging",
        storage: [{ kind: "KV", binding: "CACHE", target: "c".repeat(32) }],
        events: { config: events, queues: [] },
      });
      const workerPlan: PrepareProjectResponse["workerPlan"] = {
        file: "wrangler.jsonc",
        environments: [
          {
            environment: "staging",
            events,
            resources: [{ kind: "KV", binding: "CACHE", action: "create" }],
            unsupported: [],
            invalid: [],
            conflicts: [],
          },
        ],
      };
      api.prepare.mockResolvedValueOnce(
        scan(branch, { stack: "cloudflare-worker", startCommand: "", workerPlan }),
      );
      await act(async () => {
        const result = await current.initializeFromRepo("example", "demo", undefined, {
          projectId: "worker-1",
          provider: "github",
          branch,
        });
        expect(result.success).toBe(true);
      });
      expect(current.config.deployTarget).toBe("cloudflare");
      expect(current.config.serverId).toBeUndefined();
      expect(current.config.cloudflareRelease).toEqual(release);
      expect(current.config.workerPlan).toEqual(workerPlan);
      expect(deploymentDestinationReady(current.config, true, true)).toBe(true);
      api.prepare.mockResolvedValueOnce(scan("empty", { stack: "node" }));
      await act(async () => {
        expect((await current.rescanWithBranch("empty")).success).toBe(true);
      });
      expect(current.config.cloudflareRelease).toEqual(release);
      expect(current.config.detectedFramework).toBe("node");
      expect(current.config.framework).toBe("cloudflare-worker");
      expect(current.config.workerPlan).toBeUndefined();
      expect(deploymentDestinationReady(current.config, true, true)).toBe(false);
    },
  );

  it("keeps base bindings on a direct Git branch override and blocks an incompatible scan", async () => {
    const release = loadWorker({
      storage: [{ kind: "KV", binding: "CACHE", target: "c".repeat(32) }],
    });
    api.prepare.mockResolvedValueOnce(scan("openship", { stack: "node" }));
    await act(async () => {
      const result = await current.initializeFromRepo("example", "demo", undefined, {
        projectId: "worker-1",
        provider: "github",
        branch: "openship",
      });
      expect(result.success).toBe(true);
    });
    expect(current.config.framework).toBe("cloudflare-worker");
    expect(current.config.detectedFramework).toBe("node");
    expect(current.config.cloudflareRelease).toEqual(release);
    expect(button(baseDictionary.deploy.sidebar.saveChanges).disabled).toBe(true);
    expect(deploymentDestinationReady({ ...current.config, framework: "node" }, true, true)).toBe(
      false,
    );
    expect(api.setOptions).not.toHaveBeenCalled();
  });

  it("clears the previous Worker's credential and approvals when opening a new repository", async () => {
    loadWorker({ wranglerEnv: "staging" });
    await act(async () => {
      await current.initializeFromProject("worker-1");
    });
    expect(current.config.cloudflareRelease?.credentialId).toBe("account");
    api.prepare.mockResolvedValueOnce(scan("main"));
    await act(async () => {
      expect((await current.initializeFromRepo("example", "another")).success).toBe(true);
    });
    expect(current.config.cloudflareRelease).toBeUndefined();
    expect(current.config.workerPlan).toBeUndefined();
    expect(current.config.envVars).toEqual([]);
    expect(current.config.projectEnvBaseline).toBeNull();
    expect(current.config.deployTarget).toBe(DEFAULT_CONFIG.deployTarget);
  });
});

describe("unsaved Worker imports", () => {
  async function openWorker(
    repo: string,
    {
      provider = "github",
      owner = "example",
      rootDirectory = "app",
      staging = true,
      withDefaults = false,
    } = {},
  ) {
    const result = scan("main", {
      stack: "cloudflare-worker",
      workloadType: "web",
      rootDirectory,
      ...(withDefaults && {
        rootEnv: { COLOR: "blue", UNSELECTED: "omit" },
        openshipEnvKeys: ["COLOR"],
      }),
      installCommand: "",
      buildCommand: "",
      startCommand: "",
      workerPlan: {
        file: "wrangler.jsonc",
        environments: (staging ? ["", "staging"] : [""]).map((environment) => ({
          environment,
          resources: [],
          unsupported: [],
          invalid: [],
          conflicts: [],
        })),
      },
    });
    result.repository = {
      ...result.repository,
      name: repo,
      full_name: owner + "/" + repo,
      owner: { login: owner },
    };
    api.prepare.mockResolvedValueOnce(result);
    await act(async () => {
      expect((await current.initializeFromRepo(owner, repo, undefined, { provider })).success).toBe(
        true,
      );
    });
    const defaults = workerDestinationDefaults(current.config, true);
    if (defaults) await act(async () => current.updateConfig(defaults));
  }

  beforeEach(async () => {
    api.query = "";
    await act(async () => current.setConfig({ ...DEFAULT_CONFIG }));
    await openWorker("first");
    await act(async () =>
      current.updateConfig({
        deployTarget: "cloudflare",
        cloudflareRelease: {
          credentialId: "first-account",
          kind: "node",
          wranglerEnv: "staging",
          storage: [{ kind: "KV", binding: "CACHE", target: "c".repeat(32) }],
        },
        envVars: [{ key: "UI_THEME", value: "green", visible: true }],
      }),
    );
  });

  it.each([
    { roles: [{ name: "jobs", kind: "worker" as const, command: "bin/jobs" }] },
    { releaseCommands: ["echo deploy"] },
  ])("blocks incompatible Worker settings before project setup (%j)", async (settings) => {
    await act(async () => current.updateConfig(settings));
    await act(async () => {
      await build.startDeployment();
    });
    expect(api.ensure).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("keeps account, Wrangler environment and edits on the same source but refreshes approvals", async () => {
    await openWorker("first", { rootDirectory: "./app/" });
    expect(current.config.cloudflareRelease).toEqual({
      credentialId: "first-account",
      kind: "node",
      wranglerEnv: "staging",
    });
    expect(current.config.envVars).toContainEqual(
      expect.objectContaining({ key: "UI_THEME", value: "green" }),
    );
    expect(deploymentDestinationReady(current.config, true, true)).toBe(true);
  });

  it.each([
    { repo: "second", settings: { staging: true } },
    { repo: "second", settings: { staging: false } },
    { repo: "first", settings: { owner: "another" } },
    { repo: "first", settings: { provider: "gitlab" } },
    { repo: "first", settings: { rootDirectory: "other" } },
  ])("starts a clean Worker draft for $repo with $settings", async ({ repo, settings }) => {
    await openWorker(repo, settings);
    expect(current.config.cloudflareRelease).toEqual({ credentialId: "", kind: "node" });
    expect(current.config.envVars).toEqual([]);
    expect(deploymentDestinationReady(current.config, true, true)).toBe(false);
  });

  it("blocks setup without an account even when deployment is invoked directly", async () => {
    await openWorker("second");
    await act(async () => {
      expect(await build.startDeployment()).toBeNull();
    });
    expect(api.ensure).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("retains the linked project and compares against the last saved approval across preflight failures", async () => {
    await openWorker("shop");
    const original = {
      credentialId: "first-account",
      kind: "node" as const,
      linkedWorker: { name: "shop", version: "one", fingerprint: "a".repeat(64) },
    };
    const renewed = {
      ...original,
      linkedWorker: { name: "shop", version: "two", fingerprint: "b".repeat(64) },
    };
    api.ensure
      .mockResolvedValueOnce({ success: true, created: true, project_id: "draft" })
      .mockResolvedValue({ success: true, created: false, project_id: "draft" });
    api.buildAccess
      .mockRejectedValueOnce(new Error("Preflight failed"))
      .mockRejectedValueOnce(new Error("Second preflight failed"));
    for (const cloudflareRelease of [original, renewed]) {
      await act(async () => current.updateConfig({ cloudflareRelease }));
      await act(async () => {
        await build.startDeployment();
      });
      expect(current.config.projectId).toBe("draft");
      expect(current.config.workerDraft).toEqual(cloudflareRelease);
    }
    expect(api.ensure.mock.calls[1][0]).toMatchObject({
      projectId: "draft",
      expectedWorkerDraft: original,
      cloudflareRelease: renewed,
    });
    expect(api.buildAccess).toHaveBeenCalledTimes(2);
    expect(api.getEnv).toHaveBeenCalledWith("draft");
    expect(api.buildAccess.mock.calls[1][0]).not.toHaveProperty("workerChange");
  });

  it.each(["branch", "install command"])(
    "requires fresh approval after changing the %s of a saved linked draft",
    async (input) => {
      await openWorker("shop");
      const original = {
        credentialId: "first-account",
        kind: "node" as const,
        linkedWorker: {
          name: "shop",
          version: "one",
          fingerprint: "a".repeat(64),
          secrets: ["TOKEN"],
        },
      };
      api.ensure
        .mockResolvedValueOnce({ success: true, created: true, project_id: "draft" })
        .mockResolvedValue({ success: true, created: false, project_id: "draft" });
      api.buildAccess
        .mockRejectedValueOnce(new Error("Preflight failed"))
        .mockRejectedValueOnce(new Error("Second preflight failed"));
      await act(async () => current.updateConfig({ cloudflareRelease: original }));
      await act(async () => {
        await build.startDeployment();
      });
      if (input === "branch") {
        api.prepare.mockResolvedValueOnce(
          scan("feature", {
            stack: "cloudflare-worker",
            installCommand: "",
            buildCommand: "",
            startCommand: "",
            workerPlan: current.config.workerPlan,
          }),
        );
        await act(async () => {
          expect((await current.rescanWithBranch("feature")).success).toBe(true);
        });
        expect(current.config.branch).toBe("feature");
      } else {
        await act(async () => current.updateOptions({ installCommand: "npm ci" }));
      }
      expect(current.config.projectId).toBe("draft");
      expect(current.config.workerDraft).toEqual(original);
      expect(current.config.cloudflareRelease?.linkedWorker).toEqual({
        name: "shop",
        version: "",
        fingerprint: "",
        secrets: ["TOKEN"],
      });
      expect(deploymentDestinationReady(current.config, true, true)).toBe(false);
      await act(async () => {
        await build.startDeployment();
      });
      expect(api.ensure).toHaveBeenCalledTimes(1);
      expect(api.buildAccess).toHaveBeenCalledTimes(1);
      // The remote Worker can be unchanged when the operator approves the new source.
      await act(async () => current.updateConfig({ cloudflareRelease: original }));
      expect(deploymentDestinationReady(current.config, true, true)).toBe(true);
      await act(async () => {
        await build.startDeployment();
      });
      expect(api.buildAccess).toHaveBeenCalledTimes(2);
      expect(api.ensure.mock.calls[1][0]).toMatchObject({
        projectId: "draft",
        cloudflareRelease: original,
      });
    },
  );

  it("corrects a newly created Worker after preflight fails and remembers each saved selection", async () => {
    await openWorker("first");
    const original = {
      credentialId: "first-account",
      kind: "node" as const,
      wranglerEnv: "staging",
    };
    const corrected = { credentialId: original.credentialId, kind: original.kind };
    api.ensure
      .mockResolvedValueOnce({ success: true, created: true, project_id: "draft" })
      .mockResolvedValue({ success: true, created: false, project_id: "draft" });
    api.getEnv.mockResolvedValue({ data: [] });
    api.buildAccess
      .mockRejectedValueOnce(new Error("Check domain configuration"))
      .mockResolvedValueOnce({ success: false, message: "Retry" });
    for (const cloudflareRelease of [original, corrected, original]) {
      await act(async () => current.updateConfig({ cloudflareRelease }));
      expect(deploymentDestinationReady(current.config, true, true)).toBe(true);
      await act(async () => {
        await build.startDeployment();
      });
    }
    const requests = api.ensure.mock.calls.map(([request]) => request);
    expect(requests[0].projectId).toBeUndefined();
    expect(requests[1]).toMatchObject({
      projectId: "draft",
      expectDraft: true,
      expectedWorkerDraft: original,
      cloudflareRelease: corrected,
    });
    expect(requests[2]).toMatchObject({
      projectId: "draft",
      expectDraft: true,
      expectedWorkerDraft: corrected,
      cloudflareRelease: original,
    });
    expect(api.buildAccess.mock.calls.map(([request]) => request.projectId)).toEqual([
      "draft",
      "draft",
      "draft",
    ]);
    expect(api.mergeEnv).toHaveBeenCalledWith(
      "draft",
      expect.objectContaining({
        upserts: [expect.objectContaining({ key: "UI_THEME", value: "green" })],
      }),
    );
  });

  it("re-reads env and preserves omitted secrets when ensure matches an existing project", async () => {
    api.ensure.mockResolvedValueOnce({ success: true, created: false, project_id: "matched" });
    api.getEnv.mockResolvedValueOnce({
      data: [
        {
          id: "secret",
          key: "TOKEN",
          value: "********",
          environment: "production",
          isSecret: true,
        },
      ],
    });
    await act(async () => {
      await build.startDeployment();
    });
    expect(api.getEnv).toHaveBeenCalledWith("matched");
    expect(api.mergeEnv).toHaveBeenCalledWith(
      "matched",
      expect.objectContaining({
        upserts: [expect.objectContaining({ key: "UI_THEME", value: "green" })],
        deletes: [],
      }),
    );
    expect(api.buildAccess.mock.calls[0][0].envVars).toBeUndefined();
  });

  it.each(["account", "matched", "started"])(
    "does not reuse a fresh Worker approval after %s",
    async (reason) => {
      await openWorker("first");
      const original = {
        credentialId: "first-account",
        kind: "node" as const,
        wranglerEnv: "staging",
      };
      await act(async () => current.updateConfig({ cloudflareRelease: original }));
      api.ensure.mockResolvedValueOnce({
        success: true,
        created: reason !== "matched",
        project_id: "draft",
      });
      api.getEnv.mockResolvedValue({ data: [] });
      if (reason !== "started")
        api.buildAccess.mockResolvedValueOnce({ success: false, message: "Retry" });
      await act(async () => {
        await build.startDeployment();
      });
      await act(async () =>
        current.updateConfig({
          cloudflareRelease: {
            ...original,
            credentialId: reason === "account" ? "other" : original.credentialId,
            wranglerEnv: undefined,
          },
        }),
      );
      await act(async () => {
        await build.startDeployment();
      });
      const retry = api.ensure.mock.calls[1][0];
      expect(retry.projectId).toBeUndefined();
      expect(retry.expectedWorkerDraft).toBeUndefined();
      expect(retry.expectDraft).toBeUndefined();
    },
  );

  it("reuses an ensured project only when retrying the same app root", async () => {
    const release = { credentialId: "account", kind: "node" as const };
    for (const rootDirectory of ["app", "./app/", "other"]) {
      await openWorker("first", { rootDirectory });
      await act(async () => current.updateConfig({ cloudflareRelease: release }));
      api.ensure.mockResolvedValueOnce({ success: true, created: true, project_id: "draft" });
      api.buildAccess.mockResolvedValueOnce({ success: false, message: "Retry" });
      await act(async () => {
        await build.startDeployment();
      });
    }
    expect(api.ensure.mock.calls.map(([request]) => request.projectId)).toEqual([
      undefined,
      "draft",
      undefined,
    ]);
  });

  it("only sends the second repository's destination and variables to setup and build", async () => {
    await openWorker("second", { withDefaults: true });
    const release = { credentialId: "second-account", kind: "node" as const };
    await act(async () =>
      current.updateConfig({
        cloudflareRelease: release,
        envVars: [...current.config.envVars, { key: "SECOND", value: "yes", visible: true }],
      }),
    );
    api.ensure.mockResolvedValueOnce({ success: true, created: true, project_id: "second" });
    await act(async () => {
      await build.startDeployment();
    });
    const setup = api.ensure.mock.calls.at(-1)?.[0];
    expect(setup?.gitRepo).toBe("second");
    expect(setup?.cloudflareRelease).toEqual(release);
    expect(api.buildAccess.mock.calls.at(-1)?.[0]?.envVars).toEqual({
      COLOR: "blue",
      SECOND: "yes",
    });
  });
});

describe("deploy branch detection", () => {
  it("preserves the server-selection error code and the explicit read target", async () => {
    api.prepare.mockRejectedValueOnce(
      new ApiError(409, "Conflict", {
        code: "GITHUB_SERVER_SELECTION_REQUIRED",
        error: "Select a server",
      }),
    );
    let result: Awaited<ReturnType<DeploymentContextType["initializeFromRepo"]>>;
    await act(async () => {
      result = await current.initializeFromRepo("example", "fresh", undefined, {
        serverId: "chosen-server",
      });
    });
    expect(result!).toMatchObject({ success: false, errorCode: "GITHUB_SERVER_SELECTION_REQUIRED" });
    expect(api.prepare).toHaveBeenLastCalledWith(
      expect.objectContaining({ serverId: "chosen-server" }),
    );
  });
  it("saves only edited service overrides in their own environment scope", async () => {
    const baseline = [
      {
        key: "POSTGRES_DB",
        value: "before",
        visible: true,
        isSecret: false,
        sourceId: "env-db",
        removalDisabled: false,
      },
    ];
    await act(async () =>
      current.updateConfig({
        services: current.config.services.map(service => service.name === "web"
          ? {
            ...service,
            environmentDraft: {
              environment: "preview",
              baseline,
              rows: [{ ...baseline[0]!, value: "after" }],
            },
          } : service),
      }),
    );
    await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
    expect(api.mergeServiceEnv).toHaveBeenCalledExactlyOnceWith("project-1", "svc-web", {
      environment: "preview",
      upserts: [{ key: "POSTGRES_DB", value: "after", isSecret: false, sourceId: "env-db" }],
      deletes: [],
    });
    expect(api.saveComposeSettings).not.toHaveBeenCalled();
    expect(api.syncServices).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("cancels an existing project's wizard draft without saving or deploying", async () => {
    await act(async () => current.updateConfig({ projectName: "Unsaved name" }));
    await act(async () => button(baseDictionary.projectSettings.settingSection.cancel).click());
    expect(api.push).toHaveBeenCalledWith("/projects/project-1/advanced");
    expect(api.setOptions).not.toHaveBeenCalled();
    expect(api.syncServices).not.toHaveBeenCalled();
    expect(api.ensure).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
    await act(async () => {
      await current.initializeFromProject("project-1");
    });
    expect(current.config.projectName).toBe("My project");
  });

  it("saves only the edited Compose service and explicit removal without importing source", async () => {
    const environmentTemplates = { BASE_URL: "${BASE_URL:-https://console.example.com}" };
    await act(async () =>
      current.updateConfig({
        services: current.config.services.filter(service => service.name !== "cache").map(service =>
          service.name === "web" ? {
            ...service,
            environment: { BASE_URL: "https://console.example.com" },
            environmentTemplates,
            advanced: { environmentTemplateKeys: ["BASE_URL"] },
          } : service),
      }),
    );
    await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
    expect(api.saveComposeSettings).toHaveBeenCalledExactlyOnceWith("project-1", {
      changed: [expect.objectContaining({
        name: "web",
        environment: { BASE_URL: "https://console.example.com" },
        environmentTemplates,
        advanced: { environmentTemplateKeys: ["BASE_URL"] },
      })],
      removed: ["svc-cache"],
      expected: { "svc-web": updatedAt, "svc-cache": updatedAt },
    });
    expect(api.syncServices).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
    expect(api.push).toHaveBeenCalledWith("/projects/project-1/advanced");
  });

  it("preserves an existing portless Compose redirect on save and on a service edit", async () => {
    const redirect = { customDomain: "www.example.com", domainType: "custom", redirectTo: "example.com", redirectStatus: 308 };
    api.listServices.mockResolvedValueOnce({ services: [{ ...services[0], id: "svc-web", exposed: true,
      publicEndpoints: [{ port: 80, customDomain: "example.com", domainType: "custom" }, redirect],
    }] });
    await act(async () => { await current.initializeFromProject("project-1"); });
    await act(async () => { await build.startDeployment({ saveConfigOnly: true }); });
    expect(api.saveComposeSettings).not.toHaveBeenCalled();

    await act(async () => current.updateConfig({ services: [{ ...current.config.services[0]!, command: "nginx -g 'daemon off;'" }] }));
    await act(async () => { await build.startDeployment({ saveConfigOnly: true }); });
    expect(api.saveComposeSettings).toHaveBeenCalledExactlyOnceWith("project-1", {
      changed: [expect.objectContaining({ publicEndpoints: [expect.any(Object), expect.objectContaining(redirect)] })],
      removed: [], expected: { "svc-web": updatedAt },
    });
  });

  it("opens a saved Compose file in service mode before any service rows exist", async () => {
    api.listServices.mockResolvedValueOnce({ services: [] });
    await act(async () => { await current.initializeFromProject("draft-project"); });
    expect(current.config).toMatchObject({ projectType: "services", composePath: "infra/compose.yml", services: [] });
    await act(async () => { expect(await build.startDeployment({ saveConfigOnly: true })).toBe("draft-project"); });
    expect(api.saveComposeSettings).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("saves a restored unsaved stack once and uses the new service IDs on the next edit", async () => {
    await act(async () => current.updateConfig({
      services: current.config.services.map(service => ({ ...service, serviceId: undefined })),
      savedComposeServices: undefined,
    }));
    api.listServices.mockResolvedValueOnce({ services: [] });
    await act(async () => { await current.initializeFromProject("project-1"); });
    api.saveComposeSettings.mockResolvedValueOnce({ success: true,
      services: services.map(service => ({ ...service, id: `new-${service.name}` })),
    });
    await act(async () => { expect(await build.startDeployment({ saveConfigOnly: true })).toBe("project-1"); });
    expect(api.saveComposeSettings).toHaveBeenCalledExactlyOnceWith("project-1", {
      changed: services.map(({ name }) => expect.objectContaining({ name })), removed: [], expected: {},
    });
    expect(current.config.services[0]?.serviceId).toBe("new-web");
    await act(async () => { await build.startDeployment({ saveConfigOnly: true }); });
    expect(api.saveComposeSettings).toHaveBeenCalledTimes(1);
  });

  it("blocks a stale saved stack before writing project options or environment", async () => {
    api.listServices.mockResolvedValueOnce({ services: [] });
    await act(async () => { await current.initializeFromProject("project-1"); });
    await act(async () => { expect(await build.startDeployment({ saveConfigOnly: true })).toBeNull(); });
    expect(api.setOptions).not.toHaveBeenCalled();
    expect(api.saveComposeSettings).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("blocks cancel and duplicate saves while configuration is being saved", async () => {
    let finish!: () => void;
    api.setOptions.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
    expect(button(baseDictionary.projectSettings.settingSection.cancel).disabled).toBe(true);
    await act(async () => {
      button(baseDictionary.projectSettings.settingSection.cancel).click();
      button(baseDictionary.deploy.sidebar.saving).click();
    });
    expect(api.setOptions).toHaveBeenCalledTimes(1);
    expect(api.push).not.toHaveBeenCalled();
    await act(async () => {
      finish();
    });
    expect(api.push).toHaveBeenCalledWith("/projects/project-1/advanced");
  });

  it.each([true, false])(
    "preserves saved GitHub reporting through hydration, branch scan, save and deploy (self-hosted: %s)",
    async (selfHosted) => {
      api.selfHosted = selfHosted;
      const githubChecks = {
        enabled: false,
        deployment: true,
        services: ["web"],
        includeErrors: false,
      };
      const response = await api.getInfo();
      api.getInfo.mockResolvedValue({
        data: { project: { ...response.data.project, githubChecks } },
      });
      await act(async () => {
        await current.initializeFromProject("project-1");
      });
      expect(current.config.githubChecks).toEqual(githubChecks);
      await act(async () => current.updateConfig({ branches: ["main", "openship"] }));
      await selectBranch("openship");
      expect(current.config.githubChecks).toEqual(githubChecks);
      await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
      expect(api.setOptions).toHaveBeenCalledWith(
        "project-1",
        expect.objectContaining({ githubChecks }),
      );
      await act(async () => {
        await build.startDeployment();
      });
      expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ githubChecks }));
    },
  );

  it("keeps a new project's reporting opt-out while scanning a different Compose file", async () => {
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    const githubChecks = { enabled: false, deployment: true, services: "all" as const, includeErrors: false };
    await act(async () => current.updateConfig({ githubChecks }));
    await act(async () => { await current.rescanWithComposePath("infra/compose.yml"); });
    expect(current.config.githubChecks).toEqual(githubChecks);
  });

  it.each([{ commands: ["migrate"] }, { commands: [] }])(
    "preserves explicit release settings through rescan, save and deploy: $commands",
    async ({ commands }) => {
      await act(async () => current.updateConfig({ releaseCommands: commands }));
      api.prepare.mockResolvedValueOnce(scan("openship", { releaseCommands: ["upstream migration"] }));
      await selectBranch("openship");
      expect(current.config.releaseCommands).toEqual(commands);
      await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
      expect(api.setOptions).toHaveBeenCalledWith("project-1", expect.objectContaining({ releaseCommands: commands }));
      await act(async () => { await build.startDeployment(); });
      expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ releaseCommands: commands }));
    },
  );

  it("hydrates saved release commands when editing a project", async () => {
    api.getInfo.mockResolvedValueOnce({ data: { project: {
      id: "project-1", name: "Demo", framework: "node", gitOwner: "example", gitRepo: "demo",
      gitBranch: "main", releaseCommands: ["node migrate.js"],
    } } });
    api.listServices.mockResolvedValueOnce({ services: [] });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(current.config.releaseCommands).toEqual(["node migrate.js"]);
  });

  it("hydrates saved roles when editing a project", async () => {
    const roles = [{ name: "jobs", kind: "worker", command: "bin/jobs" }];
    api.getInfo.mockResolvedValueOnce({ data: { project: {
      id: "project-1", name: "Demo", framework: "node", gitOwner: "example", gitRepo: "demo",
      gitBranch: "main", roles,
    } } });
    api.listServices.mockResolvedValueOnce({ services: [] });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(current.config.roles).toEqual(roles);
  });

  it.each([{ roles: [{ name: "queue", kind: "worker", command: "bin/queue" }] }, { roles: [] }])(
    "preserves a saved roles setting through rescan, save and deploy: $roles",
    async ({ roles }) => {
      await act(async () => current.updateConfig({ roles: roles as never }));
      api.prepare.mockResolvedValueOnce(scan("openship", { roles: [{ name: "upstream", kind: "worker", command: "x" }] }));
      await selectBranch("openship");
      expect(current.config.roles).toEqual(roles);
      await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
      expect(api.setOptions).toHaveBeenCalledWith("project-1", expect.objectContaining({ roles }));
      await act(async () => { await build.startDeployment(); });
      expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ roles }));
    },
  );

  it.each([
    { label: "declared roles", roles: [{ name: "jobs", kind: "worker" as const, command: "bin/jobs" }] },
    { label: "a declared empty list", roles: [] },
  ])("carries $label from a new project's scan through to the ensure request", async ({ roles }) => {
    api.prepare.mockResolvedValueOnce(scan("main", { roles }));
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    expect(current.config.roles).toEqual(roles);
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ roles }));
  });

  it("offers the Worker framework only before a non-Cloudflare destination is locked", async () => {
    await act(async () =>
      current.setConfig({
        ...DEFAULT_CONFIG,
        projectType: "app",
        framework: "node",
        detectedFramework: "node",
        deployTarget: "server",
        projectId: "saved",
      }),
    );
    await act(async () => button(baseDictionary.importProject.projectSettings.change).click());
    expect(container.textContent).not.toContain("Cloudflare Worker");
    await act(async () => current.updateConfig({ detectedFramework: "cloudflare-worker" }));
    expect(container.textContent).not.toContain(
      baseDictionary.importProject.projectSettings.useDetected,
    );
    await act(async () => current.updateConfig({ projectId: undefined }));
    expect(container.textContent).toContain("Cloudflare Worker");
  });

  it("imports a native Worker as an HTTP application and scopes Wrangler settings to its framework", async () => {
    const workerPlan = {
      file: "wrangler.jsonc",
      environments: [
        { environment: "staging", resources: [], invalid: [], unsupported: [], conflicts: [] },
      ],
    };
    api.prepare.mockResolvedValueOnce(
      scan("main", { stack: "cloudflare-worker", startCommand: "", workerPlan }),
    );
    await act(async () => {
      await current.initializeFromRepo("example", "fresh");
    });
    expect(current.config.workerPlan).toEqual(workerPlan);
    expect(current.config.options.hasServer).toBe(true);
    await act(async () =>
      current.updateConfig({
        deployTarget: "cloudflare",
        cloudflareRelease: { credentialId: "account", kind: "node", wranglerEnv: "staging" },
      }),
    );
    expect(current.config.cloudflareRelease?.wranglerEnv).toBe("staging");
    await act(async () => current.updateConfig({ framework: "express" }));
    expect(current.config.cloudflareRelease).toEqual({ credentialId: "account", kind: "node" });
  });

  it.each(["cloudflare", "aws"] as const)("keeps the %s account and routes in sync with framework and workload edits", async (deployTarget) => {
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    const destination = deployTarget === "cloudflare" ? "cloudflareRelease" : "awsRelease";
    const hostingRoutes = [{ id: "primary", hostname: "app.example.org" }];
    await act(async () => current.updateConfig({
      deployTarget, hostingRoutes,
      [destination]: { credentialId: "account", kind: "node", entrypoint: "api.js", ...(deployTarget === "aws" && { region: "us-east-1" }) },
    }));
    await act(async () => current.updateOptions({ workloadType: "static", hasServer: false }));
    expect(current.config[destination]).toMatchObject({ credentialId: "account", kind: "static" });
    expect(current.config[destination]?.entrypoint).toBeUndefined();
    await act(async () => current.updateConfig({
      framework: "nextjs", options: { ...current.config.options, workloadType: "web", hasServer: true },
    }));
    expect(current.config[destination]).toMatchObject({ credentialId: "account", kind: "node" });
    expect(current.config.hostingRoutes).toEqual(hostingRoutes);
  });

  it.each(["aws", "cloudflare", "server"] as const)("submits only the routing settings used by the %s destination", async (deployTarget) => {
    const routingConfig = { cleanUrls: true };
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    await act(async () => current.updateConfig({
      options: { ...current.config.options, workloadType: "static", hasServer: false },
      deployTarget, routingConfig, hostingHostname: "APP.example.net", hostingDnsCredentialId: "dns-1",
      ...(deployTarget === "aws" ? { awsRelease: { credentialId: "account", kind: "static", region: "us-east-1" } }
        : deployTarget === "cloudflare" ? { cloudflareRelease: { credentialId: "worker", kind: "static" } } : { serverId: "server-1" }),
    }));
    await act(async () => { await build.startDeployment(); });
    if (deployTarget === "cloudflare") {
      expect(api.ensure.mock.calls.at(-1)?.[0]).toMatchObject({
        cloudflareRelease: { credentialId: "worker", kind: "static" },
        awsRelease: undefined, serverId: undefined,
      });
    }
    expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({
      routingConfig: deployTarget === "server" ? routingConfig : undefined,
    }));
    const request = api.buildAccess.mock.calls.at(-1)?.[0];
    expect(request).toBeDefined();
    expect(request.hostingDomains).toEqual(deployTarget === "aws" ? [{ hostname: "app.example.net", dnsCredentialId: "dns-1" }]
      : deployTarget === "cloudflare" ? [{hostname: "app.example.net"}] : undefined);
    if (deployTarget === "cloudflare") expect(request).toMatchObject({ deployTarget, publicEndpoints: [] });
  });

  it("submits the DNS account and review for each active hosted alias, without server routes or draft IDs", async () => {
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    await act(async () => current.updateConfig({
      deployTarget: "aws", awsRelease: { credentialId: "account", kind: "static", region: "us-east-1" },
      hostingRoutes: [
        { id: "first", hostname: "EXAMPLE.org", dnsCredentialId: "cf", replacement: "a".repeat(64) },
        { id: "second", hostname: "docs.example.com", dnsCredentialId: "do" },
      ],
    }));
    await act(async () => { await build.startDeployment(); });
    expect(api.buildAccess.mock.calls.at(-1)?.[0]).toMatchObject({ publicEndpoints: [], hostingDomains: [
      { hostname: "example.org", dnsCredentialId: "cf", replacement: "a".repeat(64) },
      { hostname: "docs.example.com", dnsCredentialId: "do" },
    ] });
    expect(api.buildAccess.mock.calls.at(-1)?.[0].hostingDomains.every((route: object) => !("id" in route))).toBe(true);
  });

  it("does not send roles for a scan that declared none", async () => {
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    expect(current.config.roles).toBeUndefined();
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure.mock.calls.at(-1)?.[0]?.roles).toBeUndefined();
  });

  it.each([false, true])("keeps the managed server on Cloud draft restoration (empty service read: %s)", async empty => {
    api.getInfo.mockResolvedValueOnce({ data: { project: {
      id: "project-1", name: "Cloud app", framework: "docker-compose", gitOwner: "example", gitRepo: "demo",
      gitBranch: "main", deployTarget: "cloud", serverId: "managed-server", workspaceId: "workspace", serverName: "Production",
    } } });
    api.listServices.mockResolvedValueOnce({ services: empty ? [] : services });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(current.config).toMatchObject({ deployTarget: "cloud", serverId: "managed-server", workspaceId: "workspace", serverName: "Production" });
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ serverId: "managed-server" }));
    expect(api.buildAccess).toHaveBeenCalledWith(expect.objectContaining({ deployTarget: "cloud", serverId: "managed-server" }));
  });

  it("seeds a new project from openship.json and lets the operator remove a command", async () => {
    api.prepare.mockResolvedValueOnce(scan("main", { releaseCommands: ["node migrate.js"] }));
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    expect(current.config.releaseCommands).toEqual(["node migrate.js"]);
    const advanced = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
      .find((el) => el.textContent?.startsWith(baseDictionary.importProject.buildSettings.advanced));
    expect(advanced).toBeDefined();
    await act(async () => advanced!.click());
    const command = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Command 1"]');
    expect(command?.value).toBe("node migrate.js");
    const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove command 1"]');
    expect(remove).not.toBeNull();
    await act(async () => remove!.click());
    expect(current.config.releaseCommands).toEqual([]);
  });

  it("does not auto-select Workers on a server project when another branch introduces Wrangler", async () => {
    api.prepare.mockResolvedValueOnce(
      scan("openship", { stack: "cloudflare-worker", startCommand: "" }),
    );
    await act(async () => {
      expect((await current.rescanWithBranch("openship")).success).toBe(true);
    });
    expect(current.config.detectedFramework).toBe("cloudflare-worker");
    expect(current.config.framework).toBe("unknown");
    expect(current.config.deployTarget).toBe("server");
    await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
    expect(api.showToast).toHaveBeenCalledWith("Please select a framework", "error", "Error");
    expect(api.setOptions).not.toHaveBeenCalled();
    expect(api.ensure).not.toHaveBeenCalled();
    await act(async () => button("Vite").click());
    expect(current.config.framework).toBe("vite");
  });

  it("clears the previous Worker plan when switching to a branch without Wrangler", async () => {
    const workerPlan = { file: "wrangler.toml", error: "invalid" as const, environments: [] };
    api.prepare.mockResolvedValueOnce(scan("main", { stack: "cloudflare-worker", workerPlan }));
    await act(async () => {
      await current.initializeFromRepo("example", "fresh");
    });
    expect(current.config.workerPlan).toEqual(workerPlan);
    await selectBranch("openship");
    expect(current.config.branch).toBe("openship");
    expect(current.config.workerPlan).toBeUndefined();
  });

  it("seeds commands found on another branch of a new, unedited project", async () => {
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    api.prepare.mockResolvedValueOnce(scan("openship", { releaseCommands: ["node migrate.js"] }));
    await selectBranch("openship");
    expect(current.config.releaseCommands).toEqual(["node migrate.js"]);
  });

  it("keeps the Compose path and selected destination from an uploaded folder", async () => {
    api.folderScan.mockResolvedValue({
      ...scan("main", { projectType: "services", composePath: "ops/compose.yml", services }),
      name: "Storefront", serverId: "host-1", workspaceId: "plan-1",
    });
    await act(async () => { await current.initializeFromUpload("folder-1"); });
    expect(current.config).toMatchObject({
      projectType: "services", composePath: "ops/compose.yml", uploadSessionId: "folder-1",
      serverId: "host-1", workspaceId: "plan-1",
    });
  });

  it("keeps the scanned workspace and its apps for an uploaded monorepo", async () => {
    const workspace = { packageManager: "pnpm", prepareCommand: "pnpm install" };
    api.folderScan.mockResolvedValue({
      ...scan("main", {
        projectType: "monorepo", monorepoWorkspace: workspace,
        monorepoApps: [{ ...scan("main"), id: "web", name: "web", rootDirectory: "apps/web" }],
      }),
      name: "Storefront",
    });
    await act(async () => { await current.initializeFromUpload("folder-1"); });
    expect(current.config.monorepoApps?.[0]?.rootDirectory).toBe("apps/web");
    expect(current.config.monorepoWorkspace).toMatchObject(workspace);
  });

  it("keeps the server-selected Docker runtime for a published upload", async () => {
    api.folderScan.mockResolvedValue({
      ...scan("main", { stack: "docker", projectType: "docker", startCommand: "", port: 8080 }),
      name: "Reports", artifact: { entry: "Reports.dll" },
    });
    await act(async () => { await current.initializeFromUpload("zip-1"); });
    expect(current.config).toMatchObject({
      framework: "docker", projectType: "docker", runtimeMode: "docker", uploadSessionId: "zip-1",
      options: { hasServer: true, productionPort: "8080" },
    });
  });

  it.each([
    [undefined, "docker"],
    ["docker", "docker"],
    ["bare", "bare"],
  ] as const)("resolves a new app's declared runtime %s independently of memory", async (runtimeMode, expected) => {
    api.folderScan.mockResolvedValueOnce({
      ...scan("main"), serverId: "server-1", runtimeMode, resources: { memoryMb: 512 },
    });
    await act(async () => { await current.initializeFromUpload("runtime-test"); });
    expect(current.config.runtimeMode).toBe(expected);
  });

  it("uses detected folder commands, workload and destination in the deploy wizard", async () => {
    api.folderScan.mockResolvedValue({
      ...scan("main"),
      name: "Uploaded app",
      packageManager: "pnpm",
      buildCommand: "pnpm run build",
      startCommand: "pnpm run worker",
      workloadType: "worker",
      releaseCommands: ["node migrate.js"],
      serverId: "server-1",
      workspaceId: "workspace-1",
    });
    await act(async () => {
      const result = await current.initializeFromUpload("upload-1");
      expect(result.success).toBe(true);
    });
    expect(api.folderScan).toHaveBeenCalledWith("upload-1", { includeEnv: true });
    expect(current.config).toMatchObject({
      uploadSessionId: "upload-1",
      serverId: "server-1",
      workspaceId: "workspace-1",
      framework: "node",
      packageManager: "pnpm",
      releaseCommands: ["node migrate.js"],
      options: {
        buildCommand: "pnpm run build",
        startCommand: "pnpm run worker",
        workloadType: "worker",
        hasServer: false,
      },
    });
  });

  it("leaves an undetected folder editable in the normal wizard", async () => {
    api.folderScan.mockResolvedValueOnce({
      ...scan("main", { stack: "unknown", buildCommand: "", startCommand: "" }),
      name: "new-app",
    });
    await act(async () => {
      const result = await current.initializeFromUpload("unknown-folder");
      expect(result.success).toBe(true);
    });
    expect(current.config.framework).toBe("unknown");
    expect(current.config.detectedFramework).toBeNull();
    expect(current.config.options.buildCommand).toBe("");
  });

  it("imports roles from an uploaded folder", async () => {
    const roles = [{ name: "jobs", kind: "worker", command: "bin/jobs" }];
    api.folderScan.mockResolvedValue({ ...scan("main"), name: "Uploaded app", roles });
    await act(async () => {
      const result = await current.initializeFromUpload("upload-1");
      expect(result.success).toBe(true);
    });
    expect(current.config.roles).toEqual(roles);
  });

  it("carries unapplied Compose keys from the scan and clears them when a rescan reports none", async () => {
    const unsupportedCompose = [
      { service: "app", field: "user", reason: "user is not modeled" },
      { service: "db", field: "secrets", reason: "secrets is not modeled" },
    ];
    const compose: Partial<PrepareProjectResponse> = {
      stack: "docker-compose",
      projectType: "services",
      services: [],
    };
    api.prepare.mockResolvedValueOnce(scan("main", { ...compose, unsupportedCompose }));
    await act(async () => {
      await current.initializeFromRepo("example", "fresh");
    });
    expect(current.config.unsupportedCompose).toEqual(unsupportedCompose);

    // The other branch's Compose file no longer declares those keys.
    api.prepare.mockResolvedValueOnce(scan("openship", compose));
    await selectBranch("openship");
    expect(current.config.unsupportedCompose).toBeUndefined();
  });

  it("carries unapplied Compose keys from an uploaded folder", async () => {
    const unsupportedCompose = [{ service: "app", field: "user", reason: "user is not modeled" }];
    api.folderScan.mockResolvedValue({
      ...scan("main", { stack: "docker-compose", projectType: "services", services: [] }),
      name: "Uploaded stack",
      unsupportedCompose,
    });
    await act(async () => {
      const result = await current.initializeFromUpload("upload-1");
      expect(result.success).toBe(true);
    });
    expect(current.config.unsupportedCompose).toEqual(unsupportedCompose);
  });

  it("rescans from the branch dropdown, replaces compose defaults, and preserves project edits", async () => {
    const baseline = current.config.projectEnvBaseline;
    const secret = current.config.envVars[0];
    await act(async () =>
      current.updateConfig({
        projectName: "Unsaved name",
        envVars: [secret, { key: "APP_MODE", value: "preview", visible: true }],
      }),
    );
    expect(current.config.services).toHaveLength(3);
    expect(api.prepare).not.toHaveBeenCalled();

    await selectBranch("openship");

    expect(api.prepare).toHaveBeenCalledWith({
      projectId: "project-1",
      owner: "example",
      repo: "demo",
      branch: "openship",
      serverId: "server-1",
      env: { APP_MODE: "preview" },
      includeEnv: true,
    });
    expect(current.config).toMatchObject({
      projectId: "project-1",
      projectName: "Unsaved name",
      branch: "openship",
      projectType: "app",
      framework: "node",
      detectedFramework: "node",
      services: [],
      serviceDeploymentMode: "single",
      composePath: undefined,
      composeDefaults: undefined,
      singleAppCandidate: undefined,
      modeSnapshots: undefined,
      serverId: "server-1",
      deployTarget: "server",
      runtimeMode: "docker",
      options: {
        buildCommand: "npm run build",
        startCommand: "node server.js",
        rootDirectory: "app",
        productionPort: "8080",
      },
    });
    expect(current.config.projectEnvBaseline).toBe(baseline);
    expect(current.config.envVars).toEqual([
      secret,
      { key: "APP_MODE", value: "preview", visible: true },
    ]);

    api.prepare.mockResolvedValueOnce(
      scan("main", {
        stack: "docker-compose",
        projectType: "services",
        services: services.slice(0, 2),
        composePath: "deploy/compose.yaml",
        rootEnv: { NEW_DEFAULT: "value" },
      }),
    );
    await selectBranch("main");
    expect(current.config.framework).toBe("docker-compose");
    expect(current.config.services).toHaveLength(2);
    expect(current.config.composePath).toBe("deploy/compose.yaml");
    expect(current.config.composeDefaults?.framework).toBe("docker-compose");
    expect(current.config.rootEnvVars.map((row) => row.key)).toEqual(["NEW_DEFAULT"]);
  });

  it("opens manual framework selection when the new branch has no recognizable stack", async () => {
    api.prepare.mockResolvedValueOnce(
      scan("empty", {
        stack: "unknown",
        buildCommand: "",
        startCommand: "",
        installCommand: "",
        rootEnv: {},
        monorepoApps: undefined,
        monorepoWorkspace: undefined,
      }),
    );
    await selectBranch("empty");
    expect(current.config).toMatchObject({
      branch: "empty",
      framework: "unknown",
      detectedFramework: null,
      projectType: "app",
      services: [],
      composeDefaults: undefined,
      composePath: undefined,
      rootEnvVars: [],
    });
    expect(container.textContent).toContain(
      baseDictionary.importProject.projectSettings.selectHint,
    );
    await act(async () => button("Vite").click());
    expect(current.config.framework).toBe("vite");
    expect(container.textContent).not.toContain(
      baseDictionary.importProject.projectSettings.useDetected,
    );
  });

  it("keeps a single app's domains and redirects while updating its detected port", async () => {
    await act(async () =>
      current.updateConfig({
        projectType: "app",
        framework: "node",
        services: [],
        publicEndpoints: [
          {
            ...current.config.publicEndpoints[0],
            customDomain: "app.example.test",
            domainType: "custom",
            redirectTo: "https://www.example.test",
            redirectStatus: 308,
          },
        ],
        options: { ...current.config.options, hasServer: true, productionPort: "3000" },
      }),
    );
    await selectBranch("openship");
    expect(current.config.publicEndpoints[0]).toMatchObject({
      customDomain: "app.example.test",
      domainType: "custom",
      redirectTo: "https://www.example.test",
      redirectStatus: 308,
      port: "8080",
    });
  });

  it("keeps save disabled during detection and keeps the previous branch on failure so it can be retried", async () => {
    let reject!: (error: Error) => void;
    api.prepare.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    const previous = current.config;
    await selectBranch("openship");
    expect(current.isRescanning).toBe(true);
    expect(current.config).toBe(previous);
    expect(button(baseDictionary.deploy.sidebar.saveChanges).disabled).toBe(true);
    expect(button("main").disabled).toBe(true);
    // A second scan cannot overtake an unresolved branch scan.
    await act(async () => {
      await current.rescanWithComposePath("another.yml");
    });
    expect(api.prepare).toHaveBeenCalledTimes(1);

    await act(async () => reject(new Error("Branch is unavailable")));
    expect(current.config).toBe(previous);
    expect(current.isRescanning).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Branch is unavailable");
    expect(button(baseDictionary.deploy.sidebar.saveChanges).disabled).toBe(false);

    await selectBranch("openship");
    expect(current.config.branch).toBe("openship");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("honors an explicit branch instead of silently scanning the saved project's branch", async () => {
    await act(async () => {
      await current.initializeFromRepo("example", "demo", undefined, {
        projectId: "project-1",
        branch: "openship",
      });
    });
    expect(current.config.branch).toBe("openship");
    expect(current.config.framework).toBe("node");
    expect(current.config.detectedFramework).toBe("node");
    expect(current.config.composePath).toBeUndefined();
    expect(api.prepare.mock.lastCall?.[0].composePath).toBeUndefined();
  });

  it("keeps Dockerfile defaults as a running service when rescanning single and monorepo apps", async () => {
    const docker = scan("openship", {
      stack: "docker",
      projectType: "docker",
      category: "docker",
      startCommand: "",
      buildCommand: "",
      installCommand: "",
      port: 20128,
    });
    api.prepare.mockResolvedValueOnce(docker);
    await selectBranch("openship");
    expect(current.config).toMatchObject({
      framework: "docker",
      projectType: "docker",
      runtimeMode: "docker",
      options: { startCommand: "", hasServer: true, productionPort: "20128" },
    });

    api.prepare.mockResolvedValueOnce({
      ...docker,
      projectType: "monorepo",
      monorepoApps: [
        { ...docker, id: "web", name: "web", rootDirectory: "apps/web" },
      ],
      monorepoWorkspace: {
        packageManager: "pnpm",
        prepareCommand: "pnpm install",
      },
    });
    await selectBranch("main");
    expect(current.config.monorepoApps?.[0]).toMatchObject({
      framework: "docker",
      startCommand: "",
      hasServer: true,
      port: "20128",
    });
  });

  it("saves monorepo selections, domains and environment without deploying", async () => {
    api.getInfo.mockResolvedValueOnce({
      project: {
        id: "project-1",
        name: "mono",
        projectType: "monorepo",
        gitOwner: "acme",
        gitRepo: "mono",
        gitBranch: "main",
      },
    });
    api.listServices.mockResolvedValueOnce({
      services: [
        {
          id: "svc-api",
          kind: "monorepo",
          name: "api",
          rootDirectory: "apps/api",
          framework: "node",
          enabled: false,
          exposed: false,
          exposedPort: "3000",
          environment: { MODE: "production" },
          publicEndpoints: [{ port: 3000, customDomain: "api.example.com", domainType: "custom" }],
        },
      ],
    });
    await act(async () => {
      await current.initializeFromProject("project-1");
    });
    expect(current.config.monorepoApps?.[0]).toMatchObject({ enabled: false, exposed: false });
    await act(async () => {
      await build.startDeployment({ saveConfigOnly: true });
    });
    expect(api.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        monorepoApps: [
          expect.objectContaining({
            name: "api",
            enabled: false,
            exposed: false,
            environment: { MODE: "production" },
            publicEndpoints: [expect.objectContaining({ customDomain: "api.example.com" })],
          }),
        ],
      }),
    );
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("replaces monorepo apps, workspace defaults, and mode snapshots when returning to a plain branch", async () => {
    const app = scan("openship");
    api.prepare.mockResolvedValueOnce(
      scan("openship", {
        projectType: "monorepo",
        monorepoApps: [{ ...app, id: "web", name: "web", rootDirectory: "apps/web" }],
        monorepoWorkspace: { packageManager: "pnpm", prepareCommand: "pnpm install" },
      }),
    );
    await selectBranch("openship");
    expect(current.config.monorepoApps).toHaveLength(1);
    expect(current.config.monorepoApps?.[0]?.enabled).toBe(false);
    expect(current.config.modeSnapshots).toBeUndefined();
    await selectBranch("main");
    expect(current.config).toMatchObject({
      projectType: "app",
      framework: "node",
      monorepoApps: undefined,
      monorepoWorkspace: undefined,
      modeSnapshots: undefined,
      services: [],
    });
  });

  it("saves the scanned branch with its new build settings and clears the old compose path", async () => {
    await selectBranch("openship");
    await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
    expect(api.setOptions).toHaveBeenCalledWith(
      "project-1",
      expect.objectContaining({
        framework: "node",
        gitBranch: "openship",
        composePath: "",
        buildCommand: "npm run build",
        productionPort: 8080,
      }),
    );
    expect(api.setBranch).not.toHaveBeenCalled();
    expect(api.showToast).toHaveBeenCalledWith("Configuration saved", "success", "Saved");
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("sends the detected single-app mode to deploy even when the project previously had services", async () => {
    await selectBranch("openship");
    let deploymentId: string | null = null;
    await act(async () => {
      deploymentId = await build.startDeployment();
    });
    expect(deploymentId).toBe("deployment-1");
    expect(api.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        gitBranch: "openship",
        framework: "node",
        composePath: "",
      }),
    );
    expect(api.buildAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "openship",
        serviceDeploymentMode: "single",
        services: undefined,
      }),
    );
  });

  it("ignores a completed scan after navigating to a different project", async () => {
    let resolve!: (value: PrepareProjectResponse) => void;
    api.prepare.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await selectBranch("openship");
    await act(async () => current.updateConfig({ projectId: "project-2", repo: "different" }));
    await act(async () => resolve(scan("openship")));
    expect(current.config.projectId).toBe("project-2");
    expect(current.config.repo).toBe("different");
    expect(current.config.branch).toBe("main");
  });
});


describe("Cloud pricing is offered only at deployment time", () => {
  async function configureCloud(target: "cloud" | "server" = "cloud") {
    await selectBranch("openship");
    api.selfHosted = false;
    api.query = "";
    await act(async () => current.updateConfig({
      deployTarget: target,
      serverId: target === "cloud" ? "managed-server" : "connected-vps",
      workspaceId: target === "cloud" ? "workspace" : undefined,
      noPublicRoute: true,
    }));
  }
  it.each(["cloud", "server"] as const)("submits the selected %s target without opening pricing on success", async target => {
    await configureCloud(target);
    expect(api.showModal).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
    await act(async () => button(baseDictionary.deploy.sidebar.deploy).click());
    const serverId = target === "cloud" ? "managed-server" : "connected-vps";
    expect(api.ensure).toHaveBeenCalledWith(expect.objectContaining({ serverId }));
    expect(api.buildAccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverId, deployTarget: target }));
    expect(api.push).toHaveBeenCalledWith("/build/deployment-1");
    expect(api.showModal).not.toHaveBeenCalled();
  });
  it("opens pricing after the deployment is refused and preserves configuration", async () => {
    await configureCloud();
    const envBefore = current.config.envVars;
    api.buildAccess.mockRejectedValueOnce(new ApiError(402, "Payment Required", { code: "CLOUD_BILLING_BLOCKED" }));
    await act(async () => button(baseDictionary.deploy.sidebar.deploy).click());
    expect(api.showModal).toHaveBeenCalledOnce();
    expect(api.showModal.mock.calls[0]![0].customContent.type).toBe(CloudDeployPlanModal);
    expect(api.push).not.toHaveBeenCalled();
    expect(current.config.envVars).toEqual(envBefore);
    expect(build.state.isDeploying).toBe(false);
  });
  it("never opens pricing from a configuration-only save", async () => {
    api.setOptions.mockRejectedValueOnce(new ApiError(402, "Payment Required", { code: "PLAN_UPGRADE_REQUIRED" }));
    await act(async () => button(baseDictionary.deploy.sidebar.saveChanges).click());
    expect(api.showModal).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });
  it("handles a build-screen redeploy hitting a Cloud limit with the same pricing dialog", async () => {
    api.buildRedeploy.mockRejectedValueOnce(new ApiError(402, "Payment Required", { code: "PLAN_UPGRADE_REQUIRED", reason: "build-minutes-exhausted" }));
    await act(async () => { await build.redeploy("previous-build"); });
    expect(api.showModal).toHaveBeenCalledOnce();
    expect(api.showModal.mock.calls[0]![0].customContent.props.restriction.reason).toBe("build-minutes-exhausted");
    expect(build.state.isDeploying).toBe(false);
  });
});


it("opens source review in the existing wizard with saved destination and the fresh service set", async () => {
  const composeRevision = "a".repeat(64);
  const composeChanges = { added: ["worker"], changed: [], removed: ["cache"] };
  api.prepare.mockResolvedValueOnce(scan("main", {
    stack: "docker-compose", projectType: "services", composePath: "infra/compose.yml",
    services: [services[0]!, services[1]!, { ...services[0]!, name: "worker", image: "worker:1" }],
    composeRevision, composeChanges,
  }));
  await act(async () => {
    expect(await current.initializeFromProject("project-1", { reviewCompose: true })).toMatchObject({ success: true });
  });
  expect(api.prepare).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", branch: "main", composePath: "infra/compose.yml", rootDirectory: "old-root" }));
  expect(current.config.services.map(service => service.name)).toEqual(["web", "db", "worker"]);
  expect(current.config).toMatchObject({ composeRevision, composeChanges, serverId: "server-1", serverName: "Production", deployTarget: "server" });
  expect(api.syncServices).not.toHaveBeenCalled();
  expect(api.buildAccess).not.toHaveBeenCalled();
  await act(async () => { await build.startDeployment(); });
  expect(api.buildAccess).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project-1", composeRevision }));
});


describe("Compose source review deployment", () => {
  it("retries the wizard deployment with the reviewed revision and the same destination", async () => {
    const revision = "c".repeat(64);
    api.buildAccess.mockRejectedValueOnce(new ApiError(409, "Conflict", {
      code: "COMPOSE_REVIEW_REQUIRED", projectId: "project-1", composeRevision: revision,
      composeChanges: { added: [], changed: ["web"], removed: [] },
    }));
    await act(async () => { await build.startDeployment(); });
    expect(api.showModal).toHaveBeenCalledOnce();
    const onApply = api.showModal.mock.calls[0]![0].customContent.props.onApply;
    await act(async () => { expect(await onApply(revision)).toBe("deployment-1"); });
    expect(api.buildAccess).toHaveBeenCalledTimes(2);
    expect(api.buildAccess.mock.calls[1]![0]).toEqual({ ...api.buildAccess.mock.calls[0]![0], composeRevision: revision });
    expect(api.ensure).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "project-1" }));
  });

  async function review(hostnames = ["api.example.com"]) {
    api.query = "";
    const saved = await api.getInfo();
    api.getInfo.mockResolvedValue({
      data: {
        project: {
          ...saved.data.project,
          activeDeploymentId: "active-deployment",
          domains: [{ id: "domain-api", hostname: "api.example.com" }],
        },
      },
    });
    api.prepare.mockResolvedValueOnce(
      scan("main", {
        stack: "docker-compose",
        projectType: "services",
        composeRevision: "b".repeat(64),
        composeChanges: { added: [], changed: [], removed: ["cms"] },
        services: [
          {
            ...services[0]!,
            serviceId: "service-web",
            exposed: true,
            exposedPort: "3000",
            environmentTemplates: { API_URL: "${API_URL}" },
            publicEndpoints: hostnames.map((customDomain) => ({
              port: 3000,
              customDomain,
              domainType: "custom",
            })),
          },
        ],
      }),
    );
    await act(async () => {
      expect(
        await current.initializeFromProject("project-1", { reviewCompose: true }),
      ).toMatchObject({ success: true });
    });
  }

  it("normalizes reviewed numeric ports and submits a valid service without editing its route", async () => {
    await review();
    expect(current.config.services[0]).toMatchObject({
      serviceId: "service-web",
      environmentTemplates: { API_URL: "${API_URL}" },
      publicEndpoints: [{ port: "3000", customDomain: "api.example.com", domainType: "custom" }],
    });
    expect(current.config.services[0].publicEndpoints![0].id).toBeTruthy();
    await act(async () => {
      await build.startDeployment();
    });
    expect(api.buildAccess).toHaveBeenCalledOnce();
    const service = api.buildAccess.mock.calls[0]![0].services[0];
    expect(Value.Check(BuildServiceInput, service)).toBe(true);
    expect(service.publicEndpoints[0].port).toBe("3000");
  });

  it("deploys reviewed removals without repeating DNS setup for unchanged routes", async () => {
    await review();
    await act(async () => button(baseDictionary.deploy.sidebar.deploy).click());
    expect(api.showModal).not.toHaveBeenCalled();
    expect(api.buildAccess).toHaveBeenCalledOnce();
    expect(api.push).toHaveBeenCalledWith("/build/deployment-1");
  });

  it("shows only the new hostname and deploys after confirmation", async () => {
    await review(["api.example.com", "admin.example.com"]);
    await act(async () => button(baseDictionary.deploy.sidebar.deploy).click());
    expect(api.buildAccess).not.toHaveBeenCalled();
    expect(api.showModal).toHaveBeenCalledOnce();
    const modal = api.showModal.mock.calls[0]![0].customContent;
    expect(modal.type).toBe(DnsRecordsModal);
    expect(modal.props.targets).toEqual([
      { hostname: "admin.example.com", includeWww: false, domainId: null },
    ]);
    await act(async () => {
      modal.props.onConfirm();
    });
    expect(api.buildAccess).toHaveBeenCalledOnce();
    expect(Value.Check(BuildServiceInput, api.buildAccess.mock.calls[0]![0].services[0])).toBe(
      true,
    );
  });

  it("keeps DNS setup when an existing hostname moves to another server", async () => {
    await review();
    await act(async () => current.updateConfig({ serverId: "server-2" }));
    await act(async () => button(baseDictionary.deploy.sidebar.deploy).click());
    expect(api.buildAccess).not.toHaveBeenCalled();
    const modal = api.showModal.mock.calls[0]![0].customContent;
    expect(modal.type).toBe(DnsRecordsModal);
    expect(modal.props.serverId).toBe("server-2");
    expect(modal.props.targets).toEqual([
      { hostname: "api.example.com", includeWww: false, domainId: "domain-api" },
    ]);
  });
});

describe("AWS Compose deployment draft", () => {
  const rows = [
    { ...services[0], image: "acme/web:2", exposed: true, exposedPort: "8080", domain: "old-server", domainType: "free" as const,
      expose: ["9000"], commandArgv: ["node", "entry point.js"] },
    { ...services[1], image: "postgres:16", volumes: ["db:/data"] },
  ];
  const destination = {
    kind: "compose" as const, credentialId: "account", region: "us-east-1",
    compose: { confirmed: true, services: {
      web: { target: "fargate" as const, path: "/", port: 8080 }, db: { target: "postgres" as const },
    } },
  };

  it("requires approval for this plan, sends the same services to ensure and build, and resets approval on change", async () => {
    api.prepare.mockResolvedValueOnce(scan("main", { projectType: "services", services: rows }));
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    await act(async () => current.updateConfig({
      deployTarget: "aws", awsRelease: { ...destination, compose: { ...destination.compose, confirmed: false } },
      hostingHostname: "APP.example.net", hostingDnsCredentialId: "dns-1",
      routingDnsConnections: { "unused.example.org": "server" },
    }));
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure).not.toHaveBeenCalled();
    await act(async () => current.updateConfig({ awsRelease: destination }));
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure).toHaveBeenCalledOnce();
    const ensured = api.ensure.mock.lastCall![0];
    expect(ensured).toMatchObject({ awsRelease: destination, projectType: "services", publicEndpoints: [], serverId: undefined });
    expect(ensured.services).toMatchObject([
      { name: "web", exposed: true, exposedPort: "8080", domain: undefined, publicEndpoints: undefined,
        ports: ["9000"], commandArgv: ["node", "entry point.js"] },
      { name: "db", exposed: false, volumes: ["db:/data"] },
    ]);
    const request = api.buildAccess.mock.lastCall![0];
    expect(request.services).toEqual(ensured.services);
    expect(request.routingDns).toBeUndefined();
    expect(request.hostingDomains).toEqual([{ hostname: "app.example.net", dnsCredentialId: "dns-1" }]);
    await act(async () => current.updateConfig({ awsRelease: { ...destination, region: "eu-west-1" } }));
    expect(current.config.awsRelease?.compose?.confirmed).toBe(false);
  });

  it("sends service hostnames in the ECS plan and scopes DNS authorization to build access", async () => {
    const apiService = { ...rows[0], name: "api", exposedPort: "4000" };
    api.prepare.mockResolvedValueOnce(scan("main", { projectType: "services", services: [...rows, apiService] }));
    await act(async () => { await current.initializeFromRepo("example", "fresh"); });
    const plan = { ...destination.compose.services,
      api: { target: "fargate" as const, port: 4000, path: "/", hostnames: [""] } };
    await act(async () => current.updateConfig({
      deployTarget: "aws", awsRelease: { ...destination, compose: { confirmed: false, services: plan } },
    }));
    await act(async () => current.updateConfig(config => updateHostingRoutes(config, [
      { id: "route", hostname: "Api.example.net", dnsCredentialId: "dns-api" },
    ], "api")));
    await act(async () => current.updateConfig(config => ({
      awsRelease: { ...config.awsRelease!, compose: { ...config.awsRelease!.compose!, confirmed: true } },
    })));
    await act(async () => { await build.startDeployment(); });
    const ensured = api.ensure.mock.lastCall![0];
    expect(ensured.awsRelease.compose.services.api).toEqual({
      target: "fargate", path: "/", port: 4000, hostnames: ["api.example.net"],
    });
    expect(ensured).not.toHaveProperty("composeDomainDrafts");
    const request = api.buildAccess.mock.lastCall![0];
    expect(request.routingDns).toBeUndefined();
    expect(request.hostingDomains).toEqual([{ hostname: "api.example.net", dnsCredentialId: "dns-api" }]);
  });

  it("uses images from an uploaded Compose file without transferring the folder or creating a Git binding", async () => {
    api.folderScan.mockResolvedValueOnce({
      ...scan("main", { projectType: "services", services: rows }), name: "Uploaded Compose",
    });
    await act(async () => { await current.initializeFromUpload("uploaded-folder"); });
    await act(async () => current.updateConfig({
      deployTarget: "aws", awsRelease: { ...destination, compose: { ...destination.compose, confirmed: false } },
    }));
    await act(async () => current.updateConfig({ awsRelease: destination }));
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure.mock.lastCall![0]).toMatchObject({
      awsRelease: destination, projectType: "services", gitProvider: undefined,
      gitOwner: undefined, gitRepo: undefined, gitBranch: undefined,
    });
    expect(api.buildAccess.mock.lastCall![0]).toMatchObject({
      deployTarget: "aws", uploadSessionId: undefined, branch: undefined,
    });
  });

  const savedProject = {
    id: "project-1", name: "Saved stack", framework: "docker-compose", gitOwner: "example", gitRepo: "demo",
    gitBranch: "main", deployTarget: "aws", activeDeploymentId: null, latestDeploymentId: null, latestDeploymentStatus: null,
    awsRelease: { ...destination, compose: { confirmed: true, services: {
      web: { target: "fargate", efs: true }, api: { target: "fargate" }, db: { target: "postgres" },
    } } },
  };
  const savedRows = [
    { ...services[0], ports: ["127.0.0.1:3090:3000"], volumes: ["files:/files"] },
    { ...services[0], name: "api", ports: ["4000"] },
    rows[1],
  ];

  it("resumes a private saved draft, binds both domains and submits the original project after approval", async () => {
    api.getInfo.mockResolvedValue({ data: { project: savedProject } });
    api.listServices.mockResolvedValue({ services: savedRows });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(api.prepare).not.toHaveBeenCalled();
    expect(awsComposePlacementLocked(current.config)).toBe(false);
    expect(current.config.awsRelease?.compose?.confirmed).toBe(false);
    expect(savedProject.awsRelease.compose.confirmed).toBe(true);
    for (const [index, name] of ["web", "api"].entries()) {
      await act(async () => current.updateConfig(config => updateAwsComposeService(config, name, {
        ...config.awsRelease!.compose!.services[name], port: composePort(config.services[index]),
        path: "/", ...(index === 1 ? { hostnames: [""] } : {}),
      })));
      await act(async () => current.updateConfig(config => updateHostingRoutes(config, [
        { id: name, hostname: name + ".example.org", dnsCredentialId: "dns-" + name },
      ], index === 1 ? name : undefined)));
    }
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure).not.toHaveBeenCalled();
    await act(async () => current.updateConfig(config => ({
      awsRelease: { ...config.awsRelease!, compose: { ...config.awsRelease!.compose!, confirmed: true } },
    })));
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure).toHaveBeenCalledOnce();
    const ensured = api.ensure.mock.lastCall![0];
    expect(ensured).toMatchObject({
      projectId: "project-1", expectDraft: true, awsRelease: { credentialId: "account", region: "us-east-1", compose: {
        confirmed: true, services: { web: { path: "/", port: 3000, efs: true }, api: { port: 4000, hostnames: ["api.example.org"] } },
      } },
      services: [{ name: "web", exposed: true, exposedPort: "3000" }, { name: "api", exposed: true }, { name: "db", exposed: false }],
    });
    expect(api.buildAccess.mock.lastCall![0]).toMatchObject({
      projectId: "project-1", services: ensured.services,
      hostingDomains: [
        { hostname: "web.example.org", dnsCredentialId: "dns-web" },
        { hostname: "api.example.org", dnsCredentialId: "dns-api" },
      ],
    });
  });

  it.each([
    { latestDeploymentId: "failed-1", latestDeploymentStatus: "failed" },
    { latestDeploymentId: "queued-1", latestDeploymentStatus: "queued" },
    { activeDeploymentId: "active-1" },
    { providerUrl: "https://active.cloudfront.net" },
    { latestDeploymentId: undefined },
    { deletionInProgress: true },
  ])("locks a saved placement when deployment history is nonempty or uncertain %o", async (history) => {
    api.getInfo.mockResolvedValue({ data: { project: { ...savedProject, ...history } } });
    api.listServices.mockResolvedValue({ services: savedRows });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(awsComposePlacementLocked(current.config)).toBe(true);
  });

  it("keeps draft routes across a rescan and drops wizard DNS grants on a fresh open", async () => {
    api.getInfo.mockResolvedValue({ data: { project: savedProject } });
    api.listServices.mockResolvedValue({ services: savedRows });
    await act(async () => { await current.initializeFromProject("project-1"); });
    await act(async () => current.updateConfig(config => ({
      ...updateAwsComposeService(config, "web", { target: "fargate", port: 3000, path: "/", efs: true }),
      hostingRoutes: [{ id: "primary", hostname: "web.example.org", dnsCredentialId: "dns-1", replacement: "grant" }],
    })));
    api.prepare.mockResolvedValueOnce(scan("main", { projectType: "services", services: savedRows }));
    await act(async () => { await current.rescanWithComposePath("compose.yaml"); });
    expect(current.config.awsRelease?.compose?.services.web.path).toBe("/");
    expect(current.config.hostingRoutes?.[0].hostname).toBe("web.example.org");
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(current.config.hostingRoutes).toBeUndefined();
    expect(current.config.awsRelease?.compose?.services.web.path).toBeUndefined();
  });

  it("deploys an image-only draft without inventing a Git source from the display name or default branch", async () => {
    api.getInfo.mockResolvedValue({ data: { project: { ...savedProject, gitOwner: null, gitRepo: null } } });
    api.listServices.mockResolvedValue({ services: savedRows });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(current.config.branch).toBe("");
    await act(async () => current.updateConfig(config => ({
      awsRelease: { ...config.awsRelease!, compose: { ...config.awsRelease!.compose!, confirmed: true } },
    })));
    await act(async () => { await build.startDeployment(); });
    expect(api.ensure.mock.lastCall![0]).toMatchObject({ projectId: "project-1", gitRepo: undefined, gitOwner: undefined });
    expect(api.buildAccess.mock.lastCall![0].branch).toBeUndefined();
  });

  it("saves a reviewed capacity change via the authorized service plan without starting a release", async () => {
    api.getInfo.mockResolvedValue({ data: { project: {
      id: "project-1", name: "AWS app", framework: "docker-compose", gitOwner: "example", gitRepo: "demo",
      gitBranch: "main", deployTarget: "aws", awsRelease: destination,
    } } });
    api.listServices.mockResolvedValue({ services: rows });
    await act(async () => { await current.initializeFromProject("project-1"); });
    const scaled = { ...destination, compose: { ...destination.compose, services: {
      ...destination.compose.services, web: { ...destination.compose.services.web, replicas: 3 },
    } } };
    await act(async () => current.updateConfig({ awsRelease: scaled }));
    expect(current.config.awsRelease?.compose?.confirmed).toBe(false);
    await act(async () => { await build.startDeployment({ saveConfigOnly: true }); });
    expect(api.ensure).not.toHaveBeenCalled();
    await act(async () => current.updateConfig({ awsRelease: scaled }));
    await act(async () => { expect(await build.startDeployment({ saveConfigOnly: true })).toBe("project-1"); });
    expect(api.ensure).toHaveBeenCalledOnce();
    expect(api.ensure.mock.lastCall![0]).toMatchObject({
      projectId: "project-1", projectType: "services", awsRelease: scaled,
      services: [{ name: "web" }, { name: "db" }], publicEndpoints: undefined,
    });
    expect(api.setOptions).not.toHaveBeenCalled();
    expect(api.syncServices).not.toHaveBeenCalled();
    expect(api.buildAccess).not.toHaveBeenCalled();
  });

  it("loads a bound project with its saved service plan, including a repository rescan", async () => {
    const project = {
      id: "project-1", name: "AWS app", framework: "docker-compose", gitOwner: "example", gitRepo: "demo",
      gitBranch: "main", deployTarget: "aws", awsRelease: destination,
    };
    api.getInfo.mockResolvedValue({ data: { project } });
    api.listServices.mockResolvedValue({ services: rows });
    await act(async () => { await current.initializeFromProject("project-1"); });
    expect(current.config).toMatchObject({ deployTarget: "aws", awsRelease: destination, projectType: "services" });
    api.prepare.mockResolvedValueOnce(scan("main", { projectType: "services", services: rows }));
    await act(async () => { await current.initializeFromRepo("example", "demo", undefined, { projectId: "project-1" }); });
    expect(current.config).toMatchObject({ deployTarget: "aws", awsRelease: destination, serverId: undefined });
    await act(async () => { await build.startDeployment(); });
    expect(api.buildAccess.mock.lastCall![0]).toMatchObject({ deployTarget: "aws", serviceDeploymentMode: "services" });
  });
});
