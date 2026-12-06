import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cloud: false,
  servers: [] as Array<Record<string, unknown>>,
  denied: new Set<string>(),
  loopback: new Set<string>(),
}));

vi.mock("../src/engine/config/env", () => ({
  env: {
    get CLOUD_MODE() {
      return state.cloud;
    },
    DEPLOY_MODE: "docker",
  },
}));
vi.mock("@repo/db", () => ({
  repos: {
    server: { listByOrganization: async () => state.servers },
    cloudWorkspace: { findByIdInOrganization: async () => null },
  },
}));
vi.mock("../src/engine/lib/authorization", () => ({
  authorization: {
    authorize: async (_ctx: unknown, request: { resourceId: string }) => {
      if (state.denied.has(request.resourceId)) throw new Error("denied");
    },
  },
}));
vi.mock("../src/engine/lib/box-org", () => ({
  isLocalHostRow: async (server: { id: string; isLocal?: boolean }) =>
    !!server.isLocal || state.loopback.has(server.id),
}));
vi.mock("../src/engine/lib/execution-authority", () => ({ resolveExecutionAuthority: vi.fn() }));
vi.mock("../src/engine/lib/cloud-workspace-access", () => ({
  assertManagedServerCanWork: vi.fn(),
}));
vi.mock("../src/engine/modules/system/server-access", () => ({
  assertDeploymentServer: vi.fn(),
  assertServerExecution: vi.fn(),
}));

import { assistantTargets } from "../src/engine/modules/assistant/target-access";

const ctx = { organizationId: "org" } as never;
const server = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  isLocal: false,
  purpose: "deployment",
  workspaceId: null,
  ...extra,
});

describe("assistant targets on self-hosted", () => {
  beforeEach(() => {
    state.cloud = false;
    state.servers = [];
    state.denied.clear();
    state.loopback.clear();
  });

  it("offers connected servers next to this host, so agents need not run in the API container", async () => {
    state.servers = [server("agents-box")];
    expect(await assistantTargets(ctx)).toEqual([
      { id: "local", kind: "local", name: "This OpenShip host" },
      { id: "agents-box", kind: "server", name: "agents-box" },
    ]);
  });

  it("does not list this host twice or expose servers the member cannot administer", async () => {
    state.servers = [
      server("this-box", { isLocal: true }),
      server("loopback-row"),
      server("migration", { purpose: "migration_source" }),
      server("someone-elses"),
      server("agents-box"),
    ];
    state.loopback.add("loopback-row");
    state.denied.add("someone-elses");
    expect((await assistantTargets(ctx)).map((target) => target.id)).toEqual([
      "local",
      "agents-box",
    ]);
  });

  it("keeps Cloud free of a local target", async () => {
    state.cloud = true;
    state.servers = [server("agents-box")];
    expect((await assistantTargets(ctx)).map((target) => target.kind)).toEqual(["server"]);
  });
});
