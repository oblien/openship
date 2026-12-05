import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@repo/platform";

const h = vi.hoisted(() => ({
  pending: vi.fn(),
  components: vi.fn(),
  permission: vi.fn(),
}));

vi.mock("@repo/db", () => ({
  repos: {
    serviceIncident: { listByOrg: vi.fn(async () => []) },
    serverContainerStatus: { listBehindByOrg: vi.fn(async () => []) },
    project: { listByOrganization: vi.fn(async () => ({ rows: [] })) },
    server: { listByOrganization: vi.fn(async () => []) },
    mailServer: { listByOrganization: vi.fn(async () => []) },
    job: { findByKey: vi.fn(async () => null) },
  },
}));
vi.mock("@repo/platform/engine/config/env", () => ({ env: { CLOUD_MODE: true } }));
vi.mock("@repo/platform/engine/lib/authorization", () => ({
  checkPermissionOnResource: h.permission,
}));
vi.mock("@repo/platform/engine/modules/projects/pending-actions.service", () => ({
  getOrgPendingActions: h.pending,
}));
vi.mock("@repo/platform/engine/modules/system/server-containers.service", () => ({
  loadOrgContainerIssues: h.components,
}));
vi.mock("@repo/platform/engine/modules/updates/updates.service", () => ({
  listOrganizationUpdates: vi.fn(async () => []),
}));
vi.mock("../../lib/desktop-network", () => ({ desktopNetworkDisconnected: vi.fn(() => false) }));
vi.mock("../../native/execution-policy", () => ({ nativeJobsEnabled: vi.fn(() => true) }));

import { listOrganizationIssues } from "./issues.service";

beforeEach(() => {
  vi.useFakeTimers();
  h.permission.mockReset().mockResolvedValue(true);
  h.pending.mockReset().mockImplementation(() => new Promise(() => {}));
  h.components.mockReset().mockResolvedValue({
    servers: [
      {
        server: { id: "server-a", name: "Server A" },
        component: "edge",
        issue: "down",
        containerMissing: false,
      },
    ],
  });
});
afterEach(() => vi.useRealTimers());

it("returns healthy source results when one issue reader never settles", async () => {
  const ctx = { organizationId: "org-a", role: "owner" } as ExecutionContext;
  const request = listOrganizationIssues(ctx);
  await vi.advanceTimersByTimeAsync(12_001);
  const result = await Promise.race([request, Promise.resolve(null)]);

  expect(result).not.toBeNull();
  expect(result?.issues.map((issue) => issue.id)).toEqual(["component:server-a:edge"]);
  expect(result?.counts.outage).toBe(1);
});
