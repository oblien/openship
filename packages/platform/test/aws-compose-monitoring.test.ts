import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "../src";
import type { Deployment, Project } from "@repo/db";
import { composeMonitor } from "../src/engine/modules/monitoring/aws-compose";
import { openProjectUsageSampler } from "../src/engine/modules/monitoring/project-usage";
import { getProjectUsageHistory } from "../src/engine/modules/monitoring/usage-history";

const h = vi.hoisted(() => ({
  project: vi.fn(),
  active: vi.fn(),
  account: vi.fn(),
  logs: vi.fn(),
  metrics: vi.fn(),
  runtime: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  RESOURCE_BUCKET_MINUTES: 5,
  SINGLE_APP_SERVICE_KEY: "app",
  repos: {
    project: { findById: h.project },
    service: {
      listByProject: async () => [
        { id: "web-id", name: "web" },
        { id: "api-id", name: "api" },
      ],
    },
  },
}));
vi.mock("../src/engine/lib/active-deployment", () => ({ findActiveDeployment: h.active }));
vi.mock("../src/engine/lib/deployment-runtime", () => ({
  resolveDeploymentRuntimeForRead: h.runtime,
}));
vi.mock("../src/engine/lib/host-capacity", () => ({ getHostCapacity: vi.fn() }));
vi.mock("../src/engine/lib/system-debug", () => ({ systemDebug: vi.fn() }));
vi.mock("../src/engine/modules/credentials/cloud-account", () => ({
  resolveCloudAccount: h.account,
}));
const ctx = { organizationId: "org" } as ExecutionContext;
const awsRelease = { credentialId: "cred", kind: "compose", region: "us-east-1" };
const awsPublication = { revision: "rev", resource: "cluster" };
const project = {
  id: "project",
  activeDeploymentId: "dep",
  organizationId: "org",
  awsRelease,
} as Project;
const active = {
  id: "dep",
  projectId: "project",
  organizationId: "org",
  meta: {
    deployTarget: "aws",
    awsRelease,
    awsPublication,
  },
} as unknown as Deployment;
const timestamp = Date.parse("2026-01-01T10:00:00Z");
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(timestamp + 60_000);
  h.project.mockResolvedValue(project);
  h.active.mockResolvedValue(active);
  h.account.mockResolvedValue({
    capabilities: { provider: "aws", composeObservability: { metrics: h.metrics, logs: h.logs } },
  });
  h.metrics.mockResolvedValue([
    {
      name: "web",
      cpuCores: 0.5,
      memoryMb: 512,
      points: [{ timestamp, cpuPercent: 25, memoryMb: 128 }],
    },
    {
      name: "api",
      cpuCores: 1,
      memoryMb: 1024,
      points: [{ timestamp, cpuPercent: 50, memoryMb: 256 }],
    },
  ]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("reads active CloudWatch metrics once per minute and never opens a server runtime", async () => {
  const sampler = await openProjectUsageSampler(ctx, "project");
  if ("error" in sampler) throw new Error(sampler.error);
  const usage = await sampler.sample();
  await sampler.sample();
  expect(usage).toMatchObject({
    supported: true,
    overall: { cpuPercent: 75, memoryMb: 384 },
    capacity: { cpuCores: 1.5, memoryMb: 1536 },
    services: [{ serviceId: "web-id" }, { serviceId: "api-id" }],
  });
  expect(h.account).toHaveBeenCalledWith("org", "cred", "us-east-1");
  expect(h.runtime).not.toHaveBeenCalled();
  expect(h.metrics).toHaveBeenCalledTimes(1);
  await sampler.close();
});

it("scopes history to a service and keeps gaps when no CloudWatch sample was published", async () => {
  const history = await getProjectUsageHistory(ctx, "project", {
    from: new Date(timestamp).toISOString(),
    to: new Date(timestamp + 300_000).toISOString(),
    serviceKey: "api-id",
  });
  expect(history.buckets).toMatchObject([
    { hasData: true, cpuPercent: 50, memoryMb: 256 },
    { hasData: false },
  ]);
  expect(h.metrics).toHaveBeenCalledWith(
    "project",
    timestamp,
    timestamp + 300_000,
    300,
    awsPublication,
    false,
  );
});

it("deduplicates overlapping CloudWatch pages by ID and cancels the subscription", async () => {
  const entry = {
    message: "same line",
    level: "info",
    timestamp: new Date(timestamp).toISOString(),
  };
  h.logs.mockResolvedValueOnce([{ id: "one", entry }]).mockResolvedValue([
    { id: "one", entry },
    { id: "two", entry },
  ]);
  const monitor = await composeMonitor(project, active);
  const log = vi.fn();
  const stream = await monitor!.stream(log, { tail: 20 }, "web");
  expect(h.logs).toHaveBeenCalledWith(
    "project",
    expect.objectContaining({ service: "web", release: awsPublication, tail: 20 }),
  );
  await vi.advanceTimersByTimeAsync(5000);
  expect(log).toHaveBeenCalledTimes(2);
  stream.cleanup();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.logs).toHaveBeenCalledTimes(2);
});

it("rejects changed bindings and missing capabilities without falling back to Docker", async () => {
  await expect(composeMonitor({ ...project, activeDeploymentId: "new" }, active)).rejects.toThrow(
    "does not match",
  );
  expect(h.account).not.toHaveBeenCalled();
  h.account.mockResolvedValue({ capabilities: { provider: "aws" } });
  await expect(openProjectUsageSampler(ctx, "project")).rejects.toThrow("cannot monitor");
  expect(h.runtime).not.toHaveBeenCalled();
});
