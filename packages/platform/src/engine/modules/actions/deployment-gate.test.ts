import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "../../../context";
import { updateActionDeploymentRequest } from "./deployment-gate";

const h = vi.hoisted(() => ({
  workflow: vi.fn(),
  runs: vi.fn(),
  reset: vi.fn(),
  trigger: vi.fn(),
  rerun: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("@repo/db", () => ({
  repos: {
    actions: {
      actionDeployment: async () => ({
        id: "request",
        projectId: "project",
        ref: "refs/heads/main",
        revision: "sha",
        intent: { kind: "push", commitMessage: "change" },
      }),
      projectWorkflows: async () => [{ link: { required: true }, workflow: h.workflow() }],
      runsForActionDeployment: h.runs,
      resetActionDeployment: h.reset,
    },
  },
}));
vi.mock("../../lib/authorization", () => ({ authorization: {} }));
vi.mock("../../lib/execution-authority", () => ({ captureExecutionAuthority: async () => ({}) }));
vi.mock("../git/queued-pushes", () => ({}));
vi.mock("../git/provider", () => ({ projectRepository: () => ({ head: async () => "sha" }) }));
vi.mock("./project.service", () => ({
  requireActionProject: async () => ({ id: "project", autoDeploy: true }),
  getActionProjectPolicy: async () => ({}),
}));
vi.mock("./action.service", () => ({
  requireActionWorkflow: h.workflow,
  triggerActionWorkflow: h.trigger,
  rerunActionWorkflow: h.rerun,
}));
vi.mock("./github-sync", () => ({ synchronizeGitHubWorkflow: h.sync }));

const ctx = { organizationId: "org" } as ExecutionContext;
const retry = () =>
  updateActionDeploymentRequest(ctx, {
    action: "retry",
    projectId: "project",
    requestId: "request",
    idempotencyKey: "retry-key",
  });

describe.each(["github", "openship"])("required %s checks on deployment retry", (controller) => {
  const workflow = {
    id: "ci",
    controller,
    updatedAt: new Date(1000),
    definition: { name: "CI", triggers: { push: {} }, jobs: [] },
  };
  const run = {
    id: "run",
    workflowId: workflow.id,
    configuration: { workflowVersion: workflow.updatedAt.toISOString() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    h.workflow.mockReturnValue(workflow);
    h.reset.mockResolvedValue(true);
  });

  it.each(["running", "success", "failure"])(
    "avoids a new push for a matching run with status %s",
    async (status) => {
      h.runs.mockResolvedValue([{ ...run, status }]);
      await retry();
      expect(h.trigger).not.toHaveBeenCalled();
      expect(h.sync).not.toHaveBeenCalled();
      expect(h.rerun).toHaveBeenCalledTimes(status === "failure" ? 1 : 0);
      if (status === "failure")
        expect(h.rerun).toHaveBeenCalledWith(ctx, "run", "request-retry-key");
      expect(h.reset).toHaveBeenCalledOnce();
    },
  );

  it.each(["missing", "outdated"])(
    "requests one check when the workflow version is %s",
    async (state) => {
      h.runs.mockResolvedValue(
        state === "missing"
          ? []
          : [{ ...run, status: "success", configuration: { workflowVersion: "old" } }],
      );
      await retry();
      expect(h.rerun).not.toHaveBeenCalled();
      expect(h.sync).toHaveBeenCalledTimes(controller === "github" ? 1 : 0);
      expect(h.trigger).toHaveBeenCalledTimes(controller === "openship" ? 1 : 0);
      if (controller === "openship") {
        expect(h.trigger).toHaveBeenCalledWith(
          ctx,
          workflow,
          expect.objectContaining({
            eventName: "push",
            requiredBranch: "main",
            revision: "sha",
            event: {
              ref: "refs/heads/main",
              after: "sha",
              head_commit: { id: "sha", message: "change" },
            },
          }),
        );
      }
    },
  );
});
