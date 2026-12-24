import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBuildSessionStatus } from "@repo/platform/engine/modules/deployments/build-status.service";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  session: vi.fn(),
  row: vi.fn(),
  live: vi.fn(),
  queue: vi.fn(),
}));

vi.mock("@repo/platform/engine/modules/deployments/cloud-build-queue-status", () => ({ getCloudBuildQueueStatus: mocks.queue }));

vi.mock("@repo/db", () => ({
  repos: {
    deployment: { findBuildSessionByDeploymentId: mocks.row, hasLiveBuildExecution: mocks.live },
    service: { listByDeployment: async () => [], listByProject: async () => [] },
  },
}));
vi.mock("@repo/platform/engine/modules/deployments/build.service", () => ({
  loadDeployment: mocks.load,
}));
vi.mock("@repo/platform/engine/modules/deployments/session-manager", () => ({
  getSession: mocks.session,
}));
vi.mock("@repo/platform/engine/modules/deployments/compose/index", () => ({
  isMultiServiceProject: () => false,
}));
vi.mock("@repo/platform/engine/lib/secret-env", () => ({
  maskServicesEnv: (value: unknown) => value,
}));
vi.mock("@repo/platform/engine/modules/domains/project-route.service", () => ({
  resolveProjectRouteState: async () => ({ publicEndpoints: [] }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.queue.mockResolvedValue(null);
  mocks.load.mockResolvedValue({
    dep: { id: "dep-1", organizationId: "org-1", status: "cancelled" },
    project: { id: "project-1" },
  });
  mocks.row.mockResolvedValue({
    status: "building",
    startedAt: new Date("2026-09-01T00:00:00Z"),
    durationMs: null,
    logs: [],
  });
  mocks.session.mockReturnValue({ status: "building", logs: [] });
  mocks.live.mockResolvedValue(true);
});

describe("build status uses the durable outcome (#919)", () => {
  it("reopens an AWS attempt with total, command and publication times from their owners", async () => {
    const at = (seconds: number) => new Date(seconds * 1000);
    mocks.session.mockReturnValue(undefined);
    mocks.load.mockResolvedValue({
      project: { id: "project-1" },
      dep: { id: "dep-1", status: "ready", createdAt: at(0), buildDurationMs: 7000 },
    });
    const entry = (seconds: number, fields: object) => ({
      timestamp: at(seconds).toISOString(), level: "info", message: "", ...fields,
    });
    mocks.row.mockResolvedValue({
      status: "ready", createdAt: at(1), startedAt: at(5), finishedAt: at(218),
      logs: [
        entry(12, { phaseTiming: { phase: "installCommand", durationMs: 4000 } }),
        entry(12, { phaseTiming: { phase: "buildCommand", durationMs: 750 } }),
        entry(13, { step: "deploy", stepStatus: "running" }),
        entry(15, { step: "deploy", stepStatus: "completed", serviceId: "other" }),
        entry(216, { phaseTiming: { phase: "edgePublish", durationMs: 201000 } }),
        entry(217, { step: "deploy", stepStatus: "completed" }),
      ],
    });
    expect(await getBuildSessionStatus("dep-1")).toMatchObject({
      deploymentStartedAt: at(0).toISOString(), deploymentFinishedAt: at(218).toISOString(),
      buildDurationMs: 7000,
      phaseDurations: { installCommand: 4000, buildCommand: 750, deploy: 204000, edgePublish: 201000 },
    });
  });
  it("shows the stored reason when an older AWS deployment stopped logging before its failure", async () => {
    const time = new Date();
    const failed = { timestamp: time.toISOString(), level: "error", message: "Error: S3 lookup failed", seq: 13 };
    mocks.load.mockResolvedValue({ project: { id: "project-1" },
      dep: { id: "dep-1", status: "failed", errorMessage: "S3 lookup failed", meta: { awsRelease: { kind: "static" } } } });
    for (const existing of [[], [failed]]) {
      mocks.row.mockResolvedValue({ status: "failed", finishedAt: time, logs: [
        { timestamp: time.toISOString(), level: "info", message: "Publishing", seq: 12 }, ...existing,
      ] });
      const result = await getBuildSessionStatus("dep-1");
      expect(result.logs).toBe("Publishing\nError: S3 lookup failed");
      expect(result.lastEventId).toBe(13);
    }
  });
  const verification = { startedAt: "2026-11-09T10:00:00Z", urls: ["https://example.test"] };

  it("restores verification and published links without the original controller session", async () => {
    mocks.load.mockResolvedValue({ dep: { id: "dep-1", organizationId: "org-1", status: "deploying", meta: { verification } },
      project: { id: "project-1" } });
    mocks.session.mockReturnValue(undefined);
    mocks.row.mockResolvedValue({ status: "deploying", logs: [] });
    expect(await getBuildSessionStatus("dep-1")).toMatchObject({ status: "deploying", currentStep: 5, progress: 90, verification });
  });

  it.each(["cancelled", "failed", "ready"])("terminal %s overrides a previous publication receipt", async status => {
    mocks.load.mockResolvedValue({ dep: { id: "dep-1", organizationId: "org-1", status, meta: { verification } },
      project: { id: "project-1" } });
    expect((await getBuildSessionStatus("dep-1"))).not.toHaveProperty("verification");
  });

  it.each([
    ["cancelled", "cancelled"],
    ["ready", "ready"],
    ["failed", "failed"],
    ["action_required", "failed"],
    ["partial_failure", "ready"],
    ["reconciling", "ready"],
    ["no_changes", "ready"],
    ["rejected", "failed"],
  ])(
    "keeps terminal %s over an unfinished session and exposes %s to the build page",
    async (status, expected) => {
      mocks.load.mockResolvedValue({
        dep: { id: "dep-1", organizationId: "org-1", status },
        project: { id: "project-1" },
      });
      expect(await getBuildSessionStatus("dep-1")).toMatchObject({
        status: expected,
        deploymentStatus: status,
        is_active: false,
        completionPending: true,
        cancellationPending: status === "cancelled",
        buildDurationMs: null,
      });
      expect(mocks.live).toHaveBeenCalledExactlyOnceWith("dep-1", "project-1");
    },
  );

  it("still uses the live phase while the deployment is active", async () => {
    mocks.load.mockResolvedValue({
      dep: { id: "dep-1", organizationId: "org-1", status: "building" },
      project: { id: "project-1" },
    });
    mocks.session.mockReturnValue({ status: "deploying", logs: [] });
    expect(await getBuildSessionStatus("dep-1")).toMatchObject({
      status: "deploying",
      is_active: true,
      completionPending: false,
    });
    expect(mocks.live).not.toHaveBeenCalled();
  });

  it.each(["ready", "failed", "cancelled"])(
    "keeps %s cleanup pending when the lease cannot be read, then observes its release",
    async (status) => {
      mocks.load.mockResolvedValue({
        dep: { id: "dep-1", organizationId: "org-1", status },
        project: { id: "project-1" },
      });
      mocks.live.mockRejectedValueOnce(new Error("database unavailable")).mockResolvedValue(false);
      expect(await getBuildSessionStatus("dep-1")).toMatchObject({
        deploymentStatus: status, is_active: false, completionPending: true,
        cancellationPending: status === "cancelled",
      });
      expect(await getBuildSessionStatus("dep-1")).toMatchObject({
        deploymentStatus: status, is_active: false, completionPending: false, cancellationPending: false,
      });
      expect(mocks.live).toHaveBeenCalledTimes(2);
    },
  );

  it("observes cancellation committed between the deployment and session reads", async () => {
    mocks.load.mockResolvedValue({
      dep: { id: "dep-1", organizationId: "org-1", status: "building" },
      project: { id: "project-1" },
    });
    mocks.row.mockResolvedValue({ status: "cancelled", durationMs: 15_000, logs: [] });
    expect(await getBuildSessionStatus("dep-1")).toMatchObject({
      status: "cancelled",
      is_active: false,
      completionPending: true,
      cancellationPending: true,
      buildDurationMs: 15_000,
    });
  });

  it("uses the deployment's measured build result if the session finish write was lost", async () => {
    mocks.load.mockResolvedValue({
      dep: { id: "dep-1", organizationId: "org-1", status: "ready", buildDurationMs: 5000 },
      project: { id: "project-1" },
    });
    expect(await getBuildSessionStatus("dep-1")).toMatchObject({
      status: "ready",
      is_active: false,
      buildDurationMs: 5000,
    });
  });

  it("returns the stored duration after cancellation finishes instead of current elapsed time", async () => {
    mocks.row.mockResolvedValue({
      status: "cancelled",
      startedAt: new Date("2026-09-01T00:00:00Z"),
      durationMs: 3500,
      logs: [],
    });
    mocks.live.mockResolvedValue(false);
    expect(await getBuildSessionStatus("dep-1")).toMatchObject({
      status: "cancelled",
      is_active: false,
      completionPending: false,
      cancellationPending: false,
      buildDurationMs: 3500,
    });
  });
});


it("projects a queued Cloud build without an in-memory session as waiting", async () => {
  const queue = { position: 2, reason: "concurrency", simultaneousBuilds: 1, activeBuilds: 1, workspaceId: "ws" };
  mocks.load.mockResolvedValue({ dep: { id: "dep-1", organizationId: "org-1", status: "queued" }, project: { id: "project-1" } });
  mocks.row.mockResolvedValue({ status: "pending", startedAt: null, logs: [] });
  mocks.session.mockReturnValue(null);
  mocks.queue.mockResolvedValue(queue);
  expect(await getBuildSessionStatus("dep-1")).toMatchObject({ status: "queued", queue, is_active: false, buildStartedAt: null, progress: 0, completionPending: false });
});

it("restores the provider-issued URL from the completed AWS deployment", async () => {
  const dep = { id: "dep-1", organizationId: "org-1", status: "ready", url: "https://assigned.cloudfront.net", meta: { deployTarget: "aws", awsRelease: { kind: "static", region: "us-east-1", credentialId: "cred" } } };
  mocks.load.mockResolvedValue({ dep, project: { id: "project-1" } });
  expect(await getBuildSessionStatus(dep.id)).toMatchObject({ publishedUrl: dep.url, config: { deployTarget: "aws", awsRelease: dep.meta.awsRelease } });
  mocks.load.mockResolvedValue({ dep: { ...dep, status: "failed" }, project: { id: "project-1" } });
  expect(await getBuildSessionStatus(dep.id)).not.toHaveProperty("publishedUrl");
});
