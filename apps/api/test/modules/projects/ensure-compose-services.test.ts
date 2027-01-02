import "../mail/_setup-env";
import { beforeEach, describe, expect, it, vi } from "vitest";

// This suite isolates project repositories; no auth database is available.
vi.mock("@repo/platform/engine/lib/auth", () => ({ auth: {} }));

/**
 * projects/ensure must persist the compose services it is handed (#334).
 *
 * The folder-upload flow is session → scan → ensure → deploy: the scan parses
 * the uploaded docker-compose.yml, and `ensure` is the step that owns the
 * project's config. When it dropped the scan's `services`, the first deploy ran
 * the services pipeline against zero rows and failed with "No services were
 * found for this project".
 */
const projectRepo = vi.hoisted(() => ({
  findById: vi.fn(),
  findBySlugInOrg: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));

const projectGroupRepo = vi.hoisted(() => ({
  findBySlugInOrg: vi.fn(),
  listByOrganization: vi.fn(),
  listByGroup: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  softDelete: vi.fn(),
}));

const serviceRepo = vi.hoisted(() => ({
  listByProject: vi.fn(),
  syncFromCompose: vi.fn(),
  syncMonorepoApps: vi.fn(),
}));

const serverRepo = vi.hoisted(() => ({
  getInOrganization: vi.fn(),
}));

// Keep the shared routing normalizer real; all repository I/O stays isolated.
vi.mock("@repo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/db")>()),
  repos: {
    project: projectRepo,
    projectGroup: projectGroupRepo,
    service: serviceRepo,
    server: serverRepo,
    dockerMigrationRun: { findActiveForProject: vi.fn().mockResolvedValue(null) },
    settings: { listCloudLinkedOrgIds: vi.fn().mockResolvedValue([]) },
    domain: { getPrimaryByProject: vi.fn().mockResolvedValue(null) },
  },
  db: { select: vi.fn() },
  schema: {},
  eq: vi.fn(),
  getDriver: () => "postgres",
}));

vi.mock("@repo/platform/engine/modules/domains/project-route.service", () => ({
  deriveEnvironmentPublicEndpoints: vi.fn(),
  deriveNextProjectRouteState: vi.fn(() => ({ publicEndpoints: [] })),
  persistProjectRouteState: vi.fn(),
  prepareProjectRouteState: vi.fn(() => ({ projectDomains: [], publicEndpoints: [] })),
  reapplyProjectLiveRoutes: vi.fn(),
  resolveProjectRouteState: vi.fn(),
  syncProjectRouteState: vi.fn(),
}));

vi.mock("@repo/platform/engine/modules/domains/routing-apply.service", () => ({
  applyProjectRouting: vi.fn(),
}));

import { createProject, ensureProject } from "@repo/platform/engine/modules/projects/project-crud.service";
import { ENV_MASK } from "@repo/platform/engine/lib/secret-env";
import {
  newFolderSessionId,
  putFolderSession,
} from "@repo/platform/engine/modules/projects/folder/session-store";

/** A two-service compose, exactly as folder/scan returns it. */
const scannedServices = [
  {
    name: "api",
    image: "ghcr.io/acme/api:1",
    ports: ["8080:8080"],
    dependsOn: ["db"],
    environment: { NODE_ENV: "production" },
    volumes: [],
  },
  { name: "db", image: "postgres:16", volumes: ["db-data:/var/lib/postgresql/data"] },
];

const existingProject = {
  id: "proj_1",
  organizationId: "org_1",
  groupId: "grp_1",
  slug: "my-stack",
  name: "my-stack",
  environmentSlug: "production",
  gitBranch: "main",
};

describe("ensureProject compose services", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    projectRepo.findById.mockResolvedValue(null);
    projectRepo.findBySlugInOrg.mockResolvedValue(null);
    projectRepo.create.mockResolvedValue({ id: "proj_new", groupId: "grp_new" });
    projectGroupRepo.findBySlugInOrg.mockResolvedValue(null);
    projectGroupRepo.listByOrganization.mockResolvedValue({ total: 0, rows: [] });
    projectGroupRepo.create.mockResolvedValue({ id: "grp_new" });
    serviceRepo.listByProject.mockResolvedValue([]);
    serviceRepo.syncFromCompose.mockResolvedValue([]);
    serverRepo.getInOrganization.mockResolvedValue({ purpose: "deployment", id: "srv_remote" });
  });

  it("persists the scanned services on the project it creates", async () => {
    const result = await ensureProject(
      {
        name: "my-stack",
        gitProvider: "upload",
        framework: "docker-compose",
        projectType: "services",
        services: scannedServices,
      } as any,
      "org_1",
    );

    expect(result.created).toBe(true);
    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith("proj_new", scannedServices, {
      composeAuthoritative: true,
    });
  });

  it.each([false, true])("refuses preview source config before changing a production target (existing=%s, #195)", async (existing) => {
    if (existing) projectRepo.findById.mockResolvedValue(existingProject);

    await expect(ensureProject({
      name: "my-stack",
      ...(existing ? { projectId: existingProject.id } : {}),
      deploymentEnvironment: "preview",
      gitProvider: "upload",
      services: scannedServices,
    }, "org_1")).rejects.toMatchObject({ code: "DEPLOYMENT_ENVIRONMENT_TARGET_MISMATCH" });

    expect(projectRepo.update).not.toHaveBeenCalled();
    expect(projectRepo.create).not.toHaveBeenCalled();
    expect(projectGroupRepo.create).not.toHaveBeenCalled();
    expect(serviceRepo.syncFromCompose).not.toHaveBeenCalled();
  });

  it("persists scanner-backed services through the create entry point used by local import", async () => {
    await createProject(
      {
        name: "my-stack",
        gitProvider: "local",
        localPath: "/opt/apps/my-stack",
        framework: "docker-compose",
        projectType: "services",
        services: scannedServices,
      } as any,
      "org_1",
    );

    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith("proj_new", scannedServices, {
      composeAuthoritative: true,
    });
  });

  it("re-syncs the services when updating an existing project", async () => {
    projectRepo.findById.mockResolvedValue(existingProject);

    const result = await ensureProject(
      {
        projectId: "proj_1",
        name: "my-stack",
        framework: "docker-compose",
        projectType: "services",
        services: scannedServices,
      } as any,
      "org_1",
    );

    expect(result.created).toBe(false);
    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith("proj_1", scannedServices, {
      composeAuthoritative: true,
    });
  });

  it("leaves the service table alone when the request carries no services", async () => {
    await ensureProject({ name: "single-app", framework: "nextjs" } as any, "org_1");

    expect(serviceRepo.syncFromCompose).not.toHaveBeenCalled();
  });

  it("validates and persists a new project's registered-server binding", async () => {
    await createProject({ name: "remote-app", serverId: "srv_remote" } as any, "org_1");

    expect(serverRepo.getInOrganization).toHaveBeenCalledWith("srv_remote", "org_1");
    expect(projectRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "srv_remote", organizationId: "org_1" }),
      undefined,
    );
  });

  it("rejects a missing/foreign server before creating any project rows", async () => {
    serverRepo.getInOrganization.mockResolvedValue(null);

    await expect(
      createProject({ name: "remote-app", serverId: "srv_foreign" } as any, "org_1"),
    ).rejects.toThrow();

    expect(projectGroupRepo.create).not.toHaveBeenCalled();
    expect(projectRepo.create).not.toHaveBeenCalled();
  });

  it("never wipes rows with an empty list (a caller that sent services: [])", async () => {
    projectRepo.findById.mockResolvedValue(existingProject);

    await ensureProject({ projectId: "proj_1", name: "my-stack", services: [] } as any, "org_1");

    expect(serviceRepo.syncFromCompose).not.toHaveBeenCalled();
  });
});

/**
 * #336 crossover: the scan MASKS env on output, so a client echoing the scan's
 * `services` into ensure sends the sentinel. It must never be persisted — a
 * container launching with KEY=•••••••• is worse than the original bug.
 */
describe("ensureProject compose services — masked env", () => {
  const uploader = { userId: "user_1", organizationId: "org_1" } as NonNullable<Parameters<typeof ensureProject>[2]>;
  /** What the client actually receives back from folder/scan. */
  const maskedServices = [
    { name: "api", image: "ghcr.io/acme/api:1", environment: { DB_PASSWORD: ENV_MASK } },
  ];

  function seedScannedSession(overrides: Record<string, unknown> = {}): string {
    const id = newFolderSessionId();
    putFolderSession({
      id,
      orgId: "org_1",
      userId: "user_1",
      mode: "api-relay",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      stagingDir: "/tmp/openship-upload-y",
      uploaded: true,
      services: [{ name: "api", environment: { DB_PASSWORD: "s3cret" } }] as any,
      ...overrides,
    } as any);
    return id;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    projectRepo.findById.mockResolvedValue(null);
    projectRepo.findBySlugInOrg.mockResolvedValue(null);
    projectRepo.create.mockResolvedValue({ id: "proj_new", groupId: "grp_new" });
    projectGroupRepo.findBySlugInOrg.mockResolvedValue(null);
    projectGroupRepo.listByOrganization.mockResolvedValue({ total: 0, rows: [] });
    projectGroupRepo.create.mockResolvedValue({ id: "grp_new" });
    serviceRepo.listByProject.mockResolvedValue([]);
    serviceRepo.syncFromCompose.mockResolvedValue([]);
    serverRepo.getInOrganization.mockResolvedValue({ purpose: "deployment", id: "srv_remote" });
  });

  it("restores masked values from the upload session that captured them", async () => {
    const uploadSessionId = seedScannedSession();

    await ensureProject(
      { name: "my-stack", services: maskedServices, uploadSessionId } as any,
      "org_1", uploader,
    );

    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith(
      "proj_new",
      [expect.objectContaining({ environment: { DB_PASSWORD: "s3cret" } })],
      { composeAuthoritative: true },
    );
  });

  it("restores from the stored row when re-ensuring an existing project", async () => {
    projectRepo.findById.mockResolvedValue(existingProject);
    serviceRepo.listByProject.mockResolvedValue([
      { id: "svc_1", name: "api", kind: "compose", environment: { DB_PASSWORD: "from-row" } },
    ]);

    await ensureProject(
      { projectId: "proj_1", name: "my-stack", services: maskedServices } as any,
      "org_1",
    );

    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith(
      "proj_1",
      [expect.objectContaining({ environment: { DB_PASSWORD: "from-row" } })],
      { composeAuthoritative: true },
    );
  });

  it("preserves masked build arguments on a Git-backed draft without replacing the source baseline", async () => {
    projectRepo.findById.mockResolvedValue({ ...existingProject, gitOwner: "acme", gitRepo: "site" });
    serviceRepo.listByProject.mockResolvedValue([
      { name: "api", kind: "compose", buildArgs: { CHANNEL: "${CHANNEL:-stable}" } },
    ]);
    await ensureProject({
      projectId: "proj_1", name: "my-stack",
      services: [{ name: "api", build: ".", buildArgs: { CHANNEL: ENV_MASK, UNKNOWN: ENV_MASK } }],
    } as any, "org_1");
    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith(
      "proj_1",
      [expect.objectContaining({ buildArgs: { CHANNEL: "${CHANNEL:-stable}" } })],
      { composeAuthoritative: false },
    );
  });

  it("drops a masked value with no source instead of persisting the sentinel", async () => {
    await ensureProject({ name: "my-stack", services: maskedServices } as any, "org_1");

    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith(
      "proj_new",
      [expect.objectContaining({ environment: {} })],
      { composeAuthoritative: true },
    );
  });

  it.each([
    { orgId: "org_other" },
    { userId: "another-member" },
    { projectId: "another-project" },
    { uploaded: false },
    { uploading: true },
  ])("rejects an unrelated or incomplete session before restoring secrets or writing settings: %j", async (input) => {
    const uploadSessionId = seedScannedSession(input);
    await expect(ensureProject(
      { name: "my-stack", services: maskedServices, uploadSessionId } as any, "org_1", uploader,
    )).rejects.toThrow(/upload/i);
    expect(projectRepo.create).not.toHaveBeenCalled();
    expect(serviceRepo.syncFromCompose).not.toHaveBeenCalled();
  });

  it("checks the same upload ownership before direct project creation", async () => {
    const uploadSessionId = seedScannedSession({ userId: "another-member" });
    await expect(createProject(
      { name: "my-stack", services: maskedServices, uploadSessionId } as any, "org_1", undefined, uploader,
    )).rejects.toThrow(/upload/i);
    expect(projectRepo.create).not.toHaveBeenCalled();
    expect(serviceRepo.syncFromCompose).not.toHaveBeenCalled();
  });

  it("passes revealed/edited values through untouched", async () => {
    const uploadSessionId = seedScannedSession();
    const edited = [
      { name: "api", image: "ghcr.io/acme/api:1", environment: { DB_PASSWORD: "typed-by-user" } },
    ];

    await ensureProject({ name: "my-stack", services: edited, uploadSessionId } as any, "org_1", uploader);

    expect(serviceRepo.syncFromCompose).toHaveBeenCalledWith("proj_new", edited, {
      composeAuthoritative: true,
    });
    // No mask anywhere → no need to read rows back at all.
    expect(serviceRepo.listByProject).not.toHaveBeenCalled();
  });
});
