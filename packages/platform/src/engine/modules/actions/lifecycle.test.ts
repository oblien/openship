import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tick: vi.fn(),
  sync: vi.fn(),
  runners: vi.fn(),
  unsettled: vi.fn(),
  pending: vi.fn(),
  sessions: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: {
    actions: {
      unsettledRunCount: state.unsettled,
      runnerSessions: state.sessions,
      pendingActionDeploymentCount: state.pending,
      pruneDeliveries: async () => {},
      pruneRuns: async () => {},
      settleGitHubObserverDeliveries: async () => 0,
    },
  },
}));
vi.mock("../../native/execution-policy", () => ({ nativeJobsEnabled: () => true }));
vi.mock("../../lib/background-work", () => ({
  trackBackgroundWork: (work: Promise<void>) => work,
}));
vi.mock("./deployment-gate", () => ({ actionDeploymentController: { tick: async () => {} } }));
vi.mock("./execution", () => ({ actionController: { tick: state.tick } }));
vi.mock("./github-sync", () => ({ reconcileGitHubWorkflows: state.sync }));
vi.mock("./github-runners", () => ({ reconcileGitHubRunners: state.runners }));
vi.mock("./cloud-runner", () => ({ ensureConfiguredActionPools: async () => {} }));
vi.mock("./triggers", () => ({
  dispatchActionSchedules: async () => {},
  actionWebhookInbox: { tick: async () => {} },
}));
vi.mock("./storage", () => ({ actionStorageProtocol: () => ({ sweep: async () => {} }) }));

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  state.sessions.mockResolvedValue([]);
  // Keep the cold module transform outside the fake-clock shutdown assertion.
  await import("./lifecycle");
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Actions controller shutdown", () => {
  async function running() {
    let finish!: () => void;
    state.tick.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    expect(state.tick).toHaveBeenCalledOnce();
    return { lifecycle, finish };
  }

  it("keeps admission and requested refreshes running during backfill and drains all loops", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    state.sync.mockImplementation((_signal, requested) => requested ? undefined : blocked);
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(6000);
    await vi.dynamicImportSettled();
    const stopping = lifecycle.stopActionController();
    release();
    await stopping;
    expect(state.runners.mock.calls.length).toBeGreaterThan(1);
    expect(state.sync.mock.calls.filter(([, requested]) => !requested)).toHaveLength(1);
    expect(state.sync.mock.calls.filter(([, requested]) => requested).length).toBeGreaterThan(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for runner inspection without starting overlapping sweeps", async () => {
    let finish!: () => void;
    state.runners.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const lifecycle = await import("./lifecycle");
    lifecycle.startActionController();
    await vi.advanceTimersByTimeAsync(0);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(9000);
    await vi.dynamicImportSettled();
    expect(state.runners).toHaveBeenCalledOnce();
    let stopped = false;
    const stopping = lifecycle.stopActionController().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds process shutdown, stops admission, and leaves the remote execution for recovery", async () => {
    const { lifecycle, finish } = await running();
    let stopped = false;
    const stopping = lifecycle.stopActionController(500).then(() => {
      stopped = true;
    });
    expect(state.tick.mock.calls[0]![0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(499);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    finish();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state.tick).toHaveBeenCalledOnce();
  });

  it("waits for full quiescence during an instance move", async () => {
    const { lifecycle, finish } = await running();
    let stopped = false;
    const stopping = lifecycle.stopActionController().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses to move active executions or pending cleanup", async () => {
    const { assertActionsTransferReady } = await import("./lifecycle");
    state.unsettled.mockResolvedValue(1);
    await expect(assertActionsTransferReady()).rejects.toMatchObject({
      code: "ACTIONS_INSTANCE_MOVE_BUSY",
    });
    state.unsettled.mockResolvedValue(0);
    state.pending.mockResolvedValue(1);
    await expect(assertActionsTransferReady()).rejects.toMatchObject({
      code: "ACTIONS_INSTANCE_MOVE_BUSY",
    });
    state.pending.mockResolvedValue(0);
    state.sessions.mockResolvedValue([{ id: "github-session", state: "stopping" }]);
    await expect(assertActionsTransferReady()).rejects.toMatchObject({
      code: "ACTIONS_INSTANCE_MOVE_BUSY",
    });
    state.sessions.mockResolvedValue([]);
    await expect(assertActionsTransferReady()).resolves.toBeUndefined();
  });
});
