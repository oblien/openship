import { beforeEach, expect, it, vi } from "vitest";
import type { ExecutionContext } from "../../../context";
import { GitHubActionsApi } from "./github-api";

const fetchGitHub = vi.hoisted(() => vi.fn());
vi.mock("../github/github.auth", () => ({ githubFetch: fetchGitHub }));
vi.mock("../github/github.http", () => ({}));
vi.mock("../../lib/cache-store/index", () => ({}));

const api = new GitHubActionsApi({} as ExecutionContext, "owner", "repo");
beforeEach(() => {
  fetchGitHub.mockReset();
});

it("collects every registration before reconciling a missing runner", async () => {
  const runner = { id: 1, name: "runner", labels: [], busy: false, status: "online" };
  fetchGitHub.mockResolvedValueOnce({ total_count: 2, runners: [runner] });
  fetchGitHub.mockResolvedValueOnce({ total_count: 2, runners: [{ ...runner, id: 2 }] });
  expect((await api.runners()).map((item) => item.id)).toEqual([1, 2]);
  expect(
    fetchGitHub.mock.calls.map(([request]) => new URL(request.url).searchParams.get("page")),
  ).toEqual(["1", "2"]);
});

it.each([
  ["runners", () => api.runners(), "ACTIONS_GITHUB_RUNNERS_INCOMPLETE"],
  ["artifacts", () => api.artifacts("1"), "ACTIONS_GITHUB_RESPONSE_INVALID"],
  ["jobs", () => api.jobs("1", 2), "ACTIONS_GITHUB_JOBS_INCOMPLETE"],
] as const)(
  "stops on a missing %s page without treating the listing as complete",
  async (field, list, code) => {
    fetchGitHub.mockResolvedValue({ total_count: 1, [field]: [] });
    await expect(list()).rejects.toMatchObject({ code, statusCode: 502 });
    expect(fetchGitHub).toHaveBeenCalledOnce();
  },
);

it("rejects an invalid total before interpreting an empty runner list", async () => {
  fetchGitHub.mockResolvedValue({ total_count: -1, runners: [] });
  await expect(api.runners()).rejects.toMatchObject({ code: "ACTIONS_GITHUB_RESPONSE_INVALID" });
});
