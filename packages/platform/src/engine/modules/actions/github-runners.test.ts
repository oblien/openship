import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDatabase,
  createRepositories,
  schema,
  eq,
  type DatabaseConnection,
} from "@repo/db/factory";
import {
  ACTIONS_MAX_JOB_SECONDS,
  AppError,
  generateId,
  actionRunnerAdmissionKey,
} from "@repo/core";

const state = vi.hoisted(() => ({
  repo: null as any,
  organizationId: "",
  open: vi.fn(),
  remove: vi.fn(),
  registrations: vi.fn(),
  deregister: vi.fn(),
  run: vi.fn(),
  synchronize: vi.fn(),
  authorize: vi.fn(),
}));
vi.mock("@repo/db", () => ({
  repos: {
    get actions() {
      return state.repo;
    },
  },
}));
vi.mock("../../lib/execution-authority", () => ({
  resolveExecutionAuthority: async (value: unknown) => value,
}));
vi.mock("./access", () => ({ authorizeActionWorkflow: state.authorize }));
vi.mock("../../lib/encryption", () => ({
  encrypt: (value: string) => value,
  decrypt: (value: string) => value,
}));
vi.mock("../github/github.auth", () => ({ getUserStatus: vi.fn() }));
vi.mock("./github-sync", () => ({ synchronizeGitHubRun: state.synchronize }));
vi.mock("./worker-execution", () => ({
  openActionWorker: state.open,
  removeActionWorker: state.remove,
}));
vi.mock("./github-api", () => ({
  GitHubActionsApi: class {
    runners = state.registrations;
    removeRunner = state.deregister;
    run = state.run;
  },
}));
import { reconcileGitHubRunners } from "./github-runners";
let connection: DatabaseConnection;
let repo: ReturnType<typeof createRepositories>["actions"];
beforeAll(async () => {
  connection = await createDatabase({ driver: "pglite", dataDir: "memory://" });
  repo = createRepositories(connection.db, {
    encrypt: (value) => value,
    decrypt: (value) => value,
  }).actions;
  state.repo = {
    ...repo,
    runnerSessions: async () => await repo.runnerSessions(state.organizationId),
    queuedGitHubJobs: async () =>
      (await repo.queuedGitHubJobs()).filter(
        (row) => row.workflow.organizationId === state.organizationId,
      ),
  };
}, 60000);
afterAll(async () => {
  await connection?.close();
});
beforeEach(() => {
  vi.clearAllMocks();
  state.run.mockReset();
  state.synchronize.mockReset();
  state.registrations.mockResolvedValue([]);
  state.remove.mockResolvedValue(true);
  state.deregister.mockResolvedValue({ success: true });
  state.authorize.mockResolvedValue(undefined);
});
async function fixture(finished = true, destination: "cloud" | "server" = "cloud") {
  const org = (state.organizationId = generateId("org"));
  await connection.db.insert(schema.organization).values({ id: org, name: "Isolated" });
  const serverId = destination === "server" ? generateId("srv") : null;
  if (serverId)
    await connection.db.insert(schema.servers).values({
      id: serverId,
      organizationId: org,
      name: "Build host",
      sshHost: "runner.example",
      sshUser: "runner",
    });
  const runner = await repo.saveRunner({
    id: generateId("runner"),
    organizationId: org,
    name: "Temporary",
    serverId,
    cloudPoolId: serverId ? null : generateId("pool"),
    config: {
      mode: "container",
      image: "node:22",
      labels: [],
      maxParallel: 1,
      cpu: 1,
      memoryMb: 1024,
      allowDockerSocket: true,
    },
    capabilities: {
      os: "linux",
      architecture: "x64",
      docker: true,
      git: true,
      node: true,
      distribution: "ubuntu",
      version: "22.04",
    },
  });
  const authority = {
    version: 1 as const,
    userId: "owner",
    organizationId: org,
    token: null,
    restrictions: null,
  };
  const definition = { name: "CI", triggers: { push: {} }, jobs: [] };
  const workflow = await repo.saveWorkflow({
    id: generateId("wf"),
    organizationId: org,
    name: "CI",
    controller: "github",
    githubWorkflowId: "1",
    owner: "owner",
    repo: "test",
    path: ".github/workflows/ci.yml",
    ref: "main",
    source: null,
    definition,
    runnerIds: [runner.id],
    authority,
    accessPolicy: {
      version: 1,
      audience: "owner",
      owner: { provider: "github", id: "42", login: "owner" },
      users: [],
      approval: "automatic",
      forks: "deny",
    },
  });
  const runId = generateId("run"),
    jobId = generateId("job");
  const spec = {
    jobId: "build",
    name: "Build",
    labels: ["self-hosted", "openship", "linux"],
    matrix: {},
    strategy: {},
    needs: {},
    timeoutSeconds: 60,
    continueOnError: false,
    failFast: false,
    maxParallel: 1,
    concurrency: null,
    permissions: {},
    requiresDocker: false,
  };
  await repo.upsertGitHubRun(
    workflow,
    {
      id: runId,
      organizationId: org,
      workflowId: workflow.id,
      controller: "github",
      number: 1,
      attempt: 1,
      idempotencyKey: runId,
      admission: {
        state: "allowed",
        reason: "allowed",
        key: "a".repeat(64),
        workflowVersion: workflow.updatedAt.toISOString(),
        runnerIds: [runner.id],
        runnerKeys: { [runner.id]: actionRunnerAdmissionKey(runner) },
      },
      source: "on: push",
      plan: definition,
      authority,
      configuration: {
        owner: "owner",
        repo: "test",
        path: workflow.path,
        defaultBranch: "main",
        runnerIds: [runner.id],
        variables: {},
        secrets: {},
      },
      revision: "a".repeat(40),
      ref: "refs/heads/main",
      eventName: "push",
      event: {},
      actor: "owner",
      github: {
        id: "1",
        repositoryId: "10",
        workflowId: "1",
        url: "https://github.com/owner/test/actions/runs/1",
        status: "queued",
        conclusion: null,
        updatedAt: new Date().toISOString(),
      },
    },
    [
      {
        id: jobId,
        organizationId: org,
        runId,
        jobKey: "build",
        matrixIndex: 0,
        spec,
        github: {
          id: "2",
          url: "https://github.com/owner/test/actions/runs/1/job/2",
          runnerId: null,
          runnerName: null,
          steps: [],
        },
      },
    ],
  );
  const id = generateId("session");
  await repo.reserveRunnerSession({
    id,
    organizationId: org,
    workflowId: workflow.id,
    runnerId: runner.id,
    demandJobId: jobId,
    repoOwner: "owner",
    repoName: "test",
    runnerName: `openship-${id}`,
    spec,
  });
  await repo.claimRunnerSession(org, id, "fixture");
  await repo.updateRunnerSession(org, id, "fixture", {
    state: finished ? "stopping" : "running",
    workerStartedAt: new Date(),
    finishedAt: finished ? new Date() : null,
    providerWorkspaceId: "vm-owned",
    providerRequestedAt: new Date(),
    workerBinary: "/worker",
    directory: "/jobs/owned",
  });
  await repo.releaseRunnerSession(org, id, "fixture");
  await connection.db
    .update(schema.actionJob)
    .set({ status: "success", finishedAt: new Date() })
    .where(eq(schema.actionJob.id, jobId));
  return {
    org,
    id,
    runner,
    workflow,
    runId,
    jobId,
    serverId,
    get: () => repo.runnerSession(org, id),
  };
}
async function assignmentFixture() {
  const f = await fixture(false);
  const request = {
    id: "c".repeat(64),
    repository: "owner/test",
    repositoryId: "10",
    runId: "1",
    attempt: 1,
  };
  const remote = {
    id: 1,
    repository: { id: 10 },
    run_attempt: 1,
    workflow_id: 1,
    status: "in_progress",
  };
  await repo.claimRunnerSession(f.org, f.id, "fixture");
  await repo.updateRunnerSession(f.org, f.id, "fixture", { githubRunnerId: "777" });
  await repo.releaseRunnerSession(f.org, f.id, "fixture");
  const job = (await repo.job(f.org, f.jobId))!;
  await connection.db
    .update(schema.actionJob)
    .set({
      status: "running",
      finishedAt: null,
      github: { ...job.github!, runnerId: "777", runnerName: `openship-${f.id}` },
    })
    .where(eq(schema.actionJob.id, f.jobId));
  state.registrations.mockResolvedValue([{ id: 777, name: `openship-${f.id}`, busy: true }]);
  state.run.mockResolvedValue(remote);
  state.synchronize.mockImplementation(() => repo.run(f.org, f.runId));
  const admit = vi.fn(),
    release = vi.fn();
  state.open.mockResolvedValue({
    binary: "/worker",
    directory: "/jobs/owned",
    release,
    worker: {
      inspect: async () => ({
        state: "running",
        events: [],
        hasMore: false,
        githubAdmission: request,
      }),
      admitGitHub: admit,
    },
  });
  return { ...f, request, remote, admit, release };
}
describe("official GitHub runner reconciliation", () => {
  it.each([true, false])(
    "continues an authorized stop through a GitHub outage without replacing the result (completed: %s)",
    async (completed) => {
      const f = await fixture(completed);
      if (!completed) {
        await repo.claimRunnerSession(f.org, f.id, "fixture");
        await repo.updateRunnerSession(f.org, f.id, "fixture", { cancelRequestedAt: new Date() });
        await repo.releaseRunnerSession(f.org, f.id, "fixture");
      }
      state.registrations.mockRejectedValueOnce(
        Object.assign(new Error("GitHub unavailable"), { status: 503 }),
      );
      await reconcileGitHubRunners();
      expect(state.remove).toHaveBeenCalledOnce();
      expect(await f.get()).toMatchObject({ state: "stopping", error: null });
      await reconcileGitHubRunners();
      expect((await f.get())?.cleanedAt).toBeTruthy();
      expect((await f.get())?.error).toBeNull();
      expect(state.open).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "retains a terminal infrastructure error during GitHub sync only for the actual assigned runner (%s)",
    async (matchingRunner) => {
      const f = await assignmentFixture();
      await reconcileGitHubRunners();
      await repo.claimRunnerSession(f.org, f.id, "fixture");
      await repo.updateRunnerSession(f.org, f.id, "fixture", {
        state: "stopping",
        finishedAt: new Date(),
        error: "The worker stopped before confirming completion",
      });
      await repo.releaseRunnerSession(f.org, f.id, "fixture");
      const run = (await repo.run(f.org, f.runId))!;
      const job = (await repo.job(f.org, f.jobId))!;
      for (let attempt = 0; attempt < 2; attempt++) {
        await repo.upsertGitHubRun(f.workflow, run, [
          {
            ...job,
            status: "failure",
            finishedAt: new Date(),
            error: null,
            github: {
              ...job.github!,
              runnerName: matchingRunner ? `openship-${f.id}` : "another-runner",
            },
          },
        ]);
        expect((await repo.job(f.org, f.jobId))?.error).toBe(
          matchingRunner ? "The worker stopped before confirming completion" : null,
        );
      }
    },
  );

  it.each(["provider", "inspect", "github", "authorization"])(
    "keeps a running worker and its capacity through a temporary %s observation failure",
    async (stage) => {
      const f = await assignmentFixture();
      await reconcileGitHubRunners();
      const inspect = vi.fn().mockResolvedValue({ state: "running", events: [], hasMore: false });
      const release = vi.fn();
      state.open.mockResolvedValue({
        binary: "/worker",
        directory: "/jobs/owned",
        release,
        worker: { inspect },
      });
      const unavailable = Object.assign(new Error("Provider temporarily unavailable"), {
        status: 503,
      });
      if (stage === "provider") state.open.mockRejectedValueOnce(unavailable);
      if (stage === "inspect")
        inspect.mockRejectedValueOnce(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }),
          }),
        );
      if (stage === "github")
        state.registrations.mockRejectedValueOnce(
          Object.assign(new Error("rate limited"), { status: 403, credentialRejected: false }),
        );
      if (stage === "authorization") state.authorize.mockRejectedValueOnce(unavailable);
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({
        state: "running",
        finishedAt: null,
        cleanedAt: null,
        error: null,
        admittedJobId: f.jobId,
      });
      expect(state.remove).not.toHaveBeenCalled();
      expect(state.deregister).not.toHaveBeenCalled();
      expect(await repo.runnerBusy(f.org, f.runner.id)).toBe(true);
      await reconcileGitHubRunners();
      expect(inspect).toHaveBeenCalled();
      expect((await f.get())?.state).toBe("running");
      expect(state.remove).not.toHaveBeenCalled();
    },
  );

  it.each([null, "Worker exited before confirming the job result"])(
    "persists the worker result before busy registration cleanup without replacing its error (%s)",
    async (error) => {
      const f = await fixture(false);
      state.registrations.mockResolvedValue([{ id: 10, name: `openship-${f.id}`, busy: false }]);
      state.deregister.mockRejectedValueOnce({ status: 422 });
      state.open.mockResolvedValue({
        binary: "/worker",
        directory: "/jobs/owned",
        release: async () => {},
        worker: {
          inspect: async () => ({
            state: "finished",
            events: [],
            hasMore: false,
            result: { conclusion: error ? "failure" : "success", error },
          }),
        },
      });
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({ state: "stopping", error, cleanedAt: null });
      expect((await f.get())?.finishedAt).toBeTruthy();
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({ state: "finished", error });
      expect((await f.get())?.cleanedAt).toBeTruthy();
      expect(state.open).toHaveBeenCalledOnce();
    },
  );

  it("waits for GitHub's assigned runner metadata and durably admits only that assignment", async () => {
    const f = await assignmentFixture();
    const job = (await repo.job(f.org, f.jobId))!;
    await connection.db
      .update(schema.actionJob)
      .set({ github: { ...job.github!, runnerId: null, runnerName: null } })
      .where(eq(schema.actionJob.id, f.jobId));
    await reconcileGitHubRunners();
    expect(f.admit).not.toHaveBeenCalled();
    expect((await f.get())?.admissionId).toBeNull();
    expect(f.release).toHaveBeenCalledOnce();

    await connection.db
      .update(schema.actionJob)
      .set({ github: job.github })
      .where(eq(schema.actionJob.id, f.jobId));
    await reconcileGitHubRunners();
    expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, true);
    expect(await f.get()).toMatchObject({ admissionId: f.request.id, admittedJobId: f.jobId });
    await reconcileGitHubRunners(); // A lost response retries the durable decision.
    expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, true);
    expect(state.run).toHaveBeenCalledTimes(2);
    await repo.requestGitHubCancel(f.org, f.runId);
    await reconcileGitHubRunners();
    expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, false);
    expect((await f.get())?.state).toBe("stopping");
  });

  it.each([
    "repository",
    "repositoryId",
    "run",
    "attempt",
    "workflow",
    "completed",
    "nonce",
    "malformed run",
  ])("denies a mismatched %s before starting workflow code", async (mismatch) => {
    const f = await assignmentFixture();
    // A different run ID alone cannot release the original reservation.
    if (mismatch !== "workflow" && mismatch !== "completed") f.request.runId = "43";
    if (mismatch !== "run") f.remote.id = Number(f.request.runId);
    if (mismatch === "repository") f.request.repository = "other/repository";
    if (mismatch === "repositoryId") f.remote.repository.id = 99;
    if (mismatch === "attempt") f.remote.run_attempt = 2;
    if (mismatch === "workflow") f.remote.workflow_id = 99;
    if (mismatch === "completed") f.remote.status = "completed";
    if (mismatch === "nonce") f.request.id = "invalid";
    if (mismatch === "malformed run") f.request.runId = "invalid";
    await reconcileGitHubRunners();
    expect(f.admit).toHaveBeenCalledExactlyOnceWith("/worker", "/jobs/owned", f.request.id, false);
    expect(await f.get()).toMatchObject({
      state: "stopping",
      admissionId: null,
      admittedJobId: null,
    });
  });

  it("checks the repository with GitHub again for a pre-upgrade approval", async () => {
    const f = await assignmentFixture();
    await reconcileGitHubRunners();
    const run = (await repo.run(f.org, f.runId))!;
    await connection.db
      .update(schema.actionRun)
      .set({ github: { ...run.github!, repositoryId: undefined } })
      .where(eq(schema.actionRun.id, f.runId));
    f.request.repositoryId = "11";
    await reconcileGitHubRunners();
    expect(state.run).toHaveBeenCalledTimes(2);
    expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, false);
  });

  it.each([{ runId: "2" }, { attempt: 2 }, { repositoryId: "11" }])(
    "does not replay an approval for a changed assignment %j",
    async (changed) => {
      const f = await assignmentFixture();
      await reconcileGitHubRunners();
      expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, true);
      Object.assign(f.request, changed);
      await reconcileGitHubRunners();
      expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, false);
    },
  );

  it("does not admit a non-string nonce that coerces to the expected hex format", async () => {
    const f = await assignmentFixture();
    Object.assign(f.request, { id: [f.request.id] });
    await reconcileGitHubRunners();
    expect(state.run).not.toHaveBeenCalled();
    expect(await f.get()).toMatchObject({
      state: "stopping",
      admissionId: null,
      admittedJobId: null,
    });
  });

  it.each([
    { approved: true, labels: ["SELF-HOSTED", "Openship", "linux"], allow: true },
    { approved: false, labels: ["self-hosted", "openship", "linux"], allow: false },
    { approved: true, labels: ["self-hosted", "linux"], allow: false },
    { approved: true, labels: ["openship", "linux"], allow: false },
  ])(
    "checks the reassigned job's workflow and routing labels %j",
    async ({ approved, labels, allow }) => {
      const f = await assignmentFixture();
      const workflow = await repo.saveWorkflow({
        ...f.workflow,
        id: generateId("wf"),
        path: ".github/workflows/other.yml",
        githubWorkflowId: "2",
      });
      const original = (await repo.run(f.org, f.runId))!;
      const run = {
        ...original,
        id: generateId("run"),
        workflowId: workflow.id,
        idempotencyKey: "other-assignment",
        number: 2,
        github: { ...original.github!, id: "43", workflowId: "2" },
        admission: {
          ...original.admission!,
          workflowVersion: workflow.updatedAt.toISOString(),
          key: "b".repeat(64),
          state: approved ? ("allowed" as const) : ("approval_required" as const),
          reason: approved ? ("allowed" as const) : ("approval_required" as const),
        },
      };
      const originalJob = (await repo.job(f.org, f.jobId))!;
      const job = {
        ...originalJob,
        id: generateId("job"),
        runId: run.id,
        spec: { ...originalJob.spec!, labels },
        github: { ...originalJob.github!, id: "44" },
      };
      await repo.upsertGitHubRun(workflow, run, [job]);
      await connection.db
        .update(schema.actionJob)
        .set({ status: "success", finishedAt: new Date() })
        .where(eq(schema.actionJob.id, f.jobId));
      f.request.runId = "43";
      f.remote.id = 43;
      f.remote.workflow_id = 2;
      state.synchronize.mockImplementation(() => repo.run(f.org, run.id));
      await reconcileGitHubRunners();
      expect(state.synchronize).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: workflow.id }),
        f.remote,
        expect.anything(),
      );
      expect(f.admit).toHaveBeenCalledExactlyOnceWith(
        "/worker",
        "/jobs/owned",
        f.request.id,
        allow,
      );
      expect((await f.get())?.admittedJobId).toBe(allow ? job.id : null);
    },
  );

  it("retries a lost refusal without changing the decision when GitHub recovers", async () => {
    const f = await assignmentFixture();
    state.run.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
    f.admit.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "ECONNRESET" }));
    await reconcileGitHubRunners();
    await reconcileGitHubRunners();
    expect(f.admit.mock.calls.map((args) => args[3])).toEqual([false, false]);
    expect(await f.get()).toMatchObject({ state: "stopping", admittedJobId: null });
  });

  it.each([429, 503])("keeps the same runner pending during GitHub HTTP %i", async (status) => {
    const f = await assignmentFixture();
    state.run.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status }));
    await reconcileGitHubRunners();
    expect(f.admit).not.toHaveBeenCalled();
    expect(await f.get()).toMatchObject({ state: "running", error: null, admissionId: null });
    await reconcileGitHubRunners();
    expect(f.admit).toHaveBeenCalledExactlyOnceWith("/worker", "/jobs/owned", f.request.id, true);
  });

  it.each([
    ["a missing run", "43", "missing"],
    ["a refused run", "43", "refused"],
    ["a missing original run", "1", "missing"],
  ] as const)("attributes the failure correctly for %s", async (_name, runId, failure) => {
    const f = await assignmentFixture();
    await connection.db
      .update(schema.actionJob)
      .set({ status: "queued", finishedAt: null })
      .where(eq(schema.actionJob.id, f.jobId));
    // Every sweep rechecks who started the run before reserving for its jobs.
    const run = (await repo.run(f.org, f.runId))!;
    await connection.db
      .update(schema.actionRun)
      .set({ github: { ...run.github!, actor: { provider: "github", id: "42", login: "owner" } } })
      .where(eq(schema.actionRun.id, f.runId));
    f.request.runId = runId;
    f.remote.id = Number(runId);
    if (failure === "missing")
      state.run.mockRejectedValue(Object.assign(new Error("Not Found"), { status: 404 }));
    else f.remote.status = "completed";
    // A lost refusal is delivered again, with the same decision.
    f.admit.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "ECONNRESET" }));
    await reconcileGitHubRunners();
    expect((await f.get())?.state).toBe("running");
    // A refused worker still uses its Cloud allocation until cleanup.
    expect(await repo.runnerSessions(f.org)).toHaveLength(1);
    await reconcileGitHubRunners();
    expect(f.admit).toHaveBeenCalledTimes(2);
    expect(f.admit).toHaveBeenLastCalledWith("/worker", "/jobs/owned", f.request.id, false);
    expect(await f.get()).toMatchObject({ state: "stopping", admittedJobId: null });

    // The blocked worker reports its own failure on the way out.
    state.registrations.mockResolvedValue([]);
    state.open.mockResolvedValue({
      binary: "/worker",
      directory: "/jobs/owned",
      release: async () => {},
      worker: {
        inspect: async () => ({
          state: "finished",
          events: [],
          hasMore: false,
          result: { conclusion: "failure", error: "Assignment refused" },
        }),
      },
    });
    await reconcileGitHubRunners();
    expect(await f.get()).toMatchObject({ state: "finished", error: "Assignment refused" });
    // The same sweep reserves a new registration for the waiting job.
    const sessions = await repo.runnerSessions(f.org);
    expect(sessions.map((row) => row.demandJobId)).toEqual(runId === "43" ? [f.jobId] : []);
    const expected = runId === "43" ? null : "Assignment refused";
    expect((await repo.workflow(f.org, f.workflow.id))?.lastError).toBe(expected);
    expect(await repo.claimGitHubSync(f.org, f.workflow.id, "sync")).toBeTruthy();
    await repo.finishGitHubSync(f.org, f.workflow.id, "sync", null);
    expect((await repo.workflow(f.org, f.workflow.id))?.lastError).toBe(expected);
  });

  it("rejects revoked access even after the registration has accepted a job", async () => {
    const f = await assignmentFixture();
    const run = (await repo.run(f.org, f.runId))!;
    await repo.setRunAdmission(f.org, run.id, {
      ...run.admission!,
      state: "blocked",
      reason: "actor_not_allowed",
    });
    await reconcileGitHubRunners();
    expect(f.admit).toHaveBeenCalledExactlyOnceWith("/worker", "/jobs/owned", f.request.id, false);
    expect((await f.get())?.admittedJobId).toBeNull();
  });

  it("resumes asynchronous VM deletion without reconnecting or releasing capacity early", async () => {
    const f = await fixture();
    state.remove.mockResolvedValueOnce(false).mockResolvedValue(true);
    await reconcileGitHubRunners();
    expect(state.open).not.toHaveBeenCalled();
    expect(await repo.runnerBusy(f.org, f.runner.id)).toBe(true);
    expect(await repo.gitHubRunHasAllocations(f.org, f.runId)).toBe(true);
    await reconcileGitHubRunners();
    expect(state.open).not.toHaveBeenCalled();
    expect((await f.get())?.state).toBe("finished");
    expect(await repo.runnerBusy(f.org, f.runner.id)).toBe(false);
    expect(await repo.gitHubRunHasAllocations(f.org, f.runId)).toBe(false);
  });
  it("persists supervisor completion before retrying deletion", async () => {
    const f = await fixture(false);
    const release = vi.fn();
    state.open.mockResolvedValue({
      binary: "/worker",
      directory: "/jobs/owned",
      release,
      worker: {
        inspect: async () => ({
          state: "finished",
          events: [],
          hasMore: false,
          result: { conclusion: "success" },
        }),
      },
    });
    state.remove.mockResolvedValueOnce(false).mockResolvedValue(true);
    await reconcileGitHubRunners();
    expect((await f.get())?.finishedAt).toBeTruthy();
    expect((await f.get())?.cleanedAt).toBeNull();
    await reconcileGitHubRunners();
    expect(state.open).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect((await f.get())?.cleanedAt).toBeTruthy();
  });
  it("lets an ephemeral runner finish shutting down after GitHub deregisters it", async () => {
    const f = await fixture(false);
    const cancel = vi.fn();
    state.open.mockResolvedValue({
      binary: "/worker",
      directory: "/jobs/owned",
      release: async () => {},
      worker: { inspect: async () => ({ state: "running", events: [], hasMore: false }), cancel },
    });
    await reconcileGitHubRunners();
    expect(cancel).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
    expect((await f.get())?.state).toBe("running");
  });
  it("treats an already removed GitHub registration as completed cleanup", async () => {
    const f = await fixture();
    state.registrations.mockResolvedValue([{ id: 10, name: `openship-${f.id}`, busy: false }]);
    state.deregister.mockRejectedValue({ status: 404 });
    await reconcileGitHubRunners();
    expect((await f.get())?.cleanedAt).toBeTruthy();
    expect((await f.get())?.error).toBeNull();
  });
  it("does not retry a confirmed worker identity mismatch as an ordinary provider outage", async () => {
    const f = await fixture(false);
    state.open.mockRejectedValueOnce(
      new AppError("Cloud returned a different worker", 502, "ACTIONS_WORKER_IDENTITY_MISMATCH"),
    );
    await reconcileGitHubRunners();
    expect(state.remove).toHaveBeenCalledOnce();
    expect(await f.get()).toMatchObject({
      state: "stopping",
      error: "Cloud returned a different worker",
    });
    expect((await f.get())?.finishedAt).toBeTruthy();
  });
  const assignmentIdleError =
    "GitHub did not assign a job within 10 minutes. Check its runs-on labels and rerun the job.";
  const provisioningError =
    "The GitHub runner did not become ready within 15 minutes. Temporary resources are being removed.";
  const lifetimeError = "GitHub runner exceeded its maximum lifetime.";

  /** Freeze Date.now so expiry is a function of persisted timestamps, not test duration. */
  function controlledClock() {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    return {
      now,
      at: (msAgo: number) => new Date(now - msAgo),
      restore: () => clock.mockRestore(),
    };
  }

  async function clockSession(
    clock: ReturnType<typeof controlledClock>,
    patch: Partial<{
      state: "preparing" | "listening" | "running";
      createdAt: Date;
      workerStartedAt: Date | null;
      providerRequestedAt: Date | null;
      busy: boolean;
      registered: boolean;
      server: boolean;
    }>,
  ) {
    const f = await fixture(false, patch.server ? "server" : "cloud");
    const actor = { provider: "github" as const, id: "42", login: "owner" };
    const run = (await repo.run(f.org, f.runId))!;
    await connection.db
      .update(schema.actionRun)
      .set({
        finishedAt: null,
        github: { ...run.github!, status: "queued", actor, triggeringActor: actor },
      })
      .where(eq(schema.actionRun.id, f.runId));
    await connection.db
      .update(schema.actionJob)
      .set({ status: "queued", finishedAt: null })
      .where(eq(schema.actionJob.id, f.jobId));
    await connection.db
      .update(schema.actionRunnerSession)
      .set({
        state: patch.state ?? "listening",
        createdAt: patch.createdAt ?? clock.at(2 * 60 * 60_000),
        workerStartedAt:
          patch.workerStartedAt === undefined ? clock.at(60_000) : patch.workerStartedAt,
        providerRequestedAt: patch.providerRequestedAt ?? null,
        finishedAt: null,
        cleanedAt: null,
        error: null,
        cancelRequestedAt: null,
        githubRunnerId: null,
        ...(patch.server ? { providerWorkspaceId: null, workerBinary: null, directory: null } : {}),
      })
      .where(eq(schema.actionRunnerSession.id, f.id));
    state.open.mockReset();
    state.open.mockResolvedValue(null);
    state.registrations.mockResolvedValue(
      patch.registered === false
        ? []
        : [{ id: 10, name: `openship-${f.id}`, busy: patch.busy ?? false }],
    );
    return f;
  }

  it("keeps the assignment window open when a runner becomes ready long after it was reserved", async () => {
    const clock = controlledClock();
    try {
      const f = await clockSession(clock, {
        state: "listening",
        createdAt: clock.at(2 * 60 * 60_000),
        workerStartedAt: clock.at(60_000),
      });
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({
        state: "listening",
        error: null,
        cleanedAt: null,
      });
      expect(state.remove).not.toHaveBeenCalled();
    } finally {
      clock.restore();
    }
  });

  it("does not expire a worker that has just started while GitHub has not listed it", async () => {
    const clock = controlledClock();
    try {
      const f = await clockSession(clock, {
        state: "preparing",
        createdAt: clock.at(2 * 60 * 60_000),
        workerStartedAt: clock.at(60_000),
        registered: false,
      });
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({ state: "preparing", error: null, cleanedAt: null });
    } finally {
      clock.restore();
    }
  });

  it("stops a ready runner that stays unassigned for 10 minutes without moving that clock on observation", async () => {
    const clock = controlledClock();
    try {
      const f = await clockSession(clock, {
        state: "listening",
        createdAt: clock.at(12 * 60_000),
        workerStartedAt: clock.at(11 * 60_000),
      });
      await connection.db
        .update(schema.actionRunnerSession)
        .set({ updatedAt: clock.at(0) })
        .where(eq(schema.actionRunnerSession.id, f.id));
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({
        state: "stopping",
        error: assignmentIdleError,
        cleanedAt: null,
      });
      expect(state.remove).not.toHaveBeenCalled();
    } finally {
      clock.restore();
    }
  });

  it("reports stalled provisioning separately when no worker ever starts", async () => {
    const clock = controlledClock();
    try {
      const f = await clockSession(clock, {
        state: "preparing",
        createdAt: clock.at(2 * 60 * 60_000),
        workerStartedAt: null,
        providerRequestedAt: clock.at(16 * 60_000),
        registered: false,
      });
      await reconcileGitHubRunners();
      const session = await f.get();
      expect(session?.error).toBe(provisioningError);
      expect(session?.error).not.toBe(assignmentIdleError);
      expect(session?.cleanedAt).toBeTruthy();
      expect(state.remove).toHaveBeenCalledOnce();
    } finally {
      clock.restore();
    }
  });

  it("keeps a reserved session that is still inside the provisioning bound", async () => {
    const clock = controlledClock();
    try {
      const recent = await clockSession(clock, {
        state: "preparing",
        createdAt: clock.at(2 * 60 * 60_000),
        workerStartedAt: null,
        providerRequestedAt: clock.at(14 * 60_000),
        registered: false,
      });
      await reconcileGitHubRunners();
      expect(await recent.get()).toMatchObject({
        state: "preparing",
        error: null,
        cleanedAt: null,
      });

      const notRequested = await clockSession(clock, {
        state: "preparing",
        createdAt: clock.at(30 * 60_000),
        workerStartedAt: null,
        providerRequestedAt: null,
        registered: false,
      });
      await reconcileGitHubRunners();
      expect(await notRequested.get()).toMatchObject({
        state: "preparing",
        error: null,
        cleanedAt: null,
      });
      expect(await recent.get()).toMatchObject({ state: "preparing", error: null });
    } finally {
      clock.restore();
    }
  });

  it("releases a self-hosted server that never starts a worker once readiness exceeds 15 minutes", async () => {
    const clock = controlledClock();
    try {
      const f = await clockSession(clock, {
        state: "preparing",
        createdAt: clock.at(15 * 60_000 + 1),
        workerStartedAt: null,
        providerRequestedAt: null,
        registered: false,
        server: true,
      });
      expect(f.runner).toMatchObject({ serverId: f.serverId, cloudPoolId: null });
      expect(await f.get()).toMatchObject({
        state: "preparing",
        workerStartedAt: null,
        providerRequestedAt: null,
        providerWorkspaceId: null,
        workerBinary: null,
        directory: null,
        cleanedAt: null,
      });
      expect(await repo.runnerBusy(f.org, f.runner.id)).toBe(true);
      await reconcileGitHubRunners();
      const session = await f.get();
      expect(session).toMatchObject({
        state: "finished",
        error: provisioningError,
        registration: null,
      });
      expect(session?.cleanedAt).toBeTruthy();
      expect(session?.finishedAt).toBeTruthy();
      expect(session?.error).not.toBe(assignmentIdleError);
      expect(session?.error).not.toBe(lifetimeError);
      expect(await repo.runnerBusy(f.org, f.runner.id)).toBe(false);
      expect(state.open).not.toHaveBeenCalled();
      expect(state.deregister).not.toHaveBeenCalled();
      expect(state.remove).toHaveBeenCalledOnce();
      const [allocation, removedRunner] = state.remove.mock.calls[0]!;
      expect(allocation).toMatchObject({
        id: f.id,
        workerStartedAt: null,
        providerRequestedAt: null,
        providerWorkspaceId: null,
        workerBinary: null,
        directory: null,
      });
      expect(removedRunner).toMatchObject({
        id: f.runner.id,
        serverId: f.serverId,
        cloudPoolId: null,
      });
    } finally {
      clock.restore();
    }
  });

  it("keeps a self-hosted server that has had no worker for exactly 15 minutes", async () => {
    const clock = controlledClock();
    try {
      const f = await clockSession(clock, {
        state: "preparing",
        createdAt: clock.at(15 * 60_000),
        workerStartedAt: null,
        providerRequestedAt: null,
        registered: false,
        server: true,
      });
      await reconcileGitHubRunners();
      expect(await f.get()).toMatchObject({
        state: "preparing",
        error: null,
        cleanedAt: null,
        finishedAt: null,
      });
      expect(await repo.runnerBusy(f.org, f.runner.id)).toBe(true);
      expect(state.remove).not.toHaveBeenCalled();
      expect(state.deregister).not.toHaveBeenCalled();
    } finally {
      clock.restore();
    }
  });

  it("applies the hard lifetime cap to an assigned job and not the idle assignment error", async () => {
    const clock = controlledClock();
    try {
      const assigned = await clockSession(clock, {
        state: "running",
        createdAt: clock.at(30 * 60_000),
        workerStartedAt: clock.at(30 * 60_000),
        busy: true,
      });
      await reconcileGitHubRunners();
      expect(await assigned.get()).toMatchObject({
        state: "running",
        error: null,
        cleanedAt: null,
      });

      const expired = await clockSession(clock, {
        state: "running",
        createdAt: clock.at((ACTIONS_MAX_JOB_SECONDS + 900 + 60) * 1000),
        workerStartedAt: clock.at(60_000),
        busy: true,
      });
      await reconcileGitHubRunners();
      expect(await expired.get()).toMatchObject({
        state: "stopping",
        error: lifetimeError,
        cleanedAt: null,
      });
      expect(state.remove).not.toHaveBeenCalled();
    } finally {
      clock.restore();
    }
  });

  it("removes paid runtime even after credentials are revoked, then reconciles registration", async () => {
    const f = await fixture(false);
    state.registrations.mockRejectedValueOnce(
      Object.assign(new Error("GitHub credential revoked"), {
        status: 401,
        credentialRejected: true,
      }),
    );
    await reconcileGitHubRunners();
    expect(state.remove).toHaveBeenCalledOnce();
    expect(state.open).not.toHaveBeenCalled();
    expect((await f.get())?.finishedAt).toBeTruthy();
    await reconcileGitHubRunners();
    expect((await f.get())?.cleanedAt).toBeTruthy();
    expect(state.open).not.toHaveBeenCalled();
  });
});
