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

it.each([
  { role: "owner" },
  { role: "restricted" },
  { role: "owner", tokenScope: { tokenId: "test-read-token" } },
])("preserves authorized rows ahead of a stalled source for %j", async (auth) => {
  const ctx = { organizationId: "org-a", ...auth } as ExecutionContext;
  const request = listOrganizationIssues(ctx);
  await vi.advanceTimersByTimeAsync(12_001);
  const result = await Promise.race([request, Promise.resolve(null)]);

  expect(result).not.toBeNull();
  expect(result?.issues.map((issue) => issue.id)).toEqual(["component:server-a:edge"]);
  expect(result?.counts).toMatchObject({ outage: 1, partial: true });
});

it("omits denied and unconfirmed rows while counting the confirmed outage once", async () => {
  h.pending.mockResolvedValue(new Map());
  const sources = ["allowed", "denied", "unknown"];
  h.components.mockResolvedValue({ servers: sources.map(id => ({
    server: { id, name: id }, component: "edge", issue: "down", containerMissing: false,
  })) });
  h.permission.mockImplementation(async (_ctx, { resourceId }) =>
    resourceId === "unknown" ? new Promise(() => {}) : resourceId !== "denied");
  const result = listOrganizationIssues({ organizationId: "org-a", role: "restricted" } as ExecutionContext);
  await vi.advanceTimersByTimeAsync(12_001);
  expect((await result).issues.map(issue => issue.id)).toEqual(["component:allowed:edge"]);
  expect((await result).counts).toEqual({ total: 1, outage: 1, actionRequired: 0, advisory: 0, partial: true });
});

it("distinguishes a stalled reader from a complete empty feed", async () => {
  h.components.mockResolvedValue({ servers: [] });
  const ctx = { organizationId: "org-a", role: "owner" } as ExecutionContext;
  const incomplete = listOrganizationIssues(ctx);
  await vi.advanceTimersByTimeAsync(12_001);
  expect((await incomplete).counts).toMatchObject({ total: 0, partial: true });

  h.pending.mockResolvedValue(new Map());
  expect((await listOrganizationIssues(ctx)).counts).toEqual({ total: 0, outage: 0, actionRequired: 0, advisory: 0 });
});

it("does not start server readers when the permission check times out", async () => {
  h.pending.mockResolvedValue(new Map());
  h.permission.mockImplementation(() => new Promise(() => {}));
  const result = listOrganizationIssues({ organizationId: "org-a", role: "restricted" } as ExecutionContext);
  await vi.advanceTimersByTimeAsync(12_001);
  expect((await result).counts).toMatchObject({ total: 0, partial: true });
  expect(h.components).not.toHaveBeenCalled();
});
