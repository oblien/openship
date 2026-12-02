import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "../../../context";

const h = vi.hoisted(() => ({
  authorize: vi.fn(),
  listProjects: vi.fn(),
  listByUser: vi.fn(),
  findManyById: vi.fn(),
}));

vi.mock("@repo/core/diagnostics", () => ({
  reportCaughtError: vi.fn(),
  diagnostics: { error: vi.fn(), warn: vi.fn() },
}));
vi.mock("@repo/db", () => ({
  repos: {
    deployment: {
      findLatestByProjects: async () => new Map(),
      statsByProjects: async () => ({ total: 0, success: 0 }),
    },
    domain: { getPrimariesByProjects: async () => new Map() },
    service: { listByProjects: async () => new Map() },
    member: { listByUser: h.listByUser },
    organization: { findManyById: h.findManyById },
  },
}));
vi.mock("@repo/core", () => ({ safeErrorMessage: (err: unknown) => String(err) }));
vi.mock("@repo/contracts", () => ({
  OperationError: class extends Error {
    constructor(message: string) {
      super(message);
    }
  },
}));
vi.mock("../../../projects", () => ({ presentProject: (p: unknown) => p }));
vi.mock("../../lib/authorization", () => ({
  authorization: { authorize: h.authorize, checkPermissionOnResource: async () => true },
}));
vi.mock("../../lib/cloud/projects", () => ({
  fetchOrgCloudProjects: async () => ({ state: "unavailable" }),
}));
vi.mock("../../lib/cloud/scope", () => ({ canProxyCloudResources: () => true }));
vi.mock("./project.service", () => ({
  listProjects: h.listProjects,
  enrichProjectsBatch: async (rows: unknown[]) => rows,
  deploymentIsBlocked: () => false,
}));

import { getProjectHome } from "./project-home.operations";

const ctx = {
  userId: "user-1",
  organizationId: "org-a",
  role: "owner",
} as ExecutionContext;

beforeEach(() => {
  h.authorize.mockReset();
  h.listProjects.mockReset();
  h.listByUser.mockReset();
  h.findManyById.mockReset();
  h.listProjects.mockImplementation(async (orgId: string) => ({
    rows: [],
    total: orgId === "org-b" ? 2 : 0,
  }));
  h.listByUser.mockResolvedValue([
    { organizationId: "org-a" },
    { organizationId: "org-restricted" },
    { organizationId: "org-b" },
  ]);
  h.findManyById.mockResolvedValue([
    { id: "org-restricted", name: "Restricted Org" },
    { id: "org-b", name: "Org B" },
  ]);
});

describe("getProjectHome cross-org hints", () => {
  // Regression: authorize() throws NotFoundError for an org where the user is
  // a restricted member without a wildcard grant. That rejection used to wipe
  // every org's hint via the outer catch.
  it("keeps hints from other orgs when one org's authorize rejects", async () => {
    h.authorize.mockImplementation(async (c: ExecutionContext) => {
      if (c.organizationId === "org-restricted") throw new Error("project '*' not found");
      return { ...c, role: "member" };
    });

    const home = await getProjectHome(ctx);

    expect(home.otherOrgs).toEqual([{ organizationId: "org-b", name: "Org B", projectCount: 2 }]);
  });

  it("never computes cross-org hints for a restricted context", async () => {
    h.authorize.mockImplementation(async (c: ExecutionContext) => ({ ...c, role: "member" }));

    const home = await getProjectHome({ ...ctx, role: "restricted" } as ExecutionContext);

    expect(h.authorize).not.toHaveBeenCalled();
    expect(home.otherOrgs).toEqual([]);
  });
});
