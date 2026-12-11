import { describe, expect, it, vi } from "vitest";

const getFile = vi.fn();
vi.mock("@repo/platform/engine/lib/platform", () => ({ getPlatformKernel: () => ({ git: { getFile } }) }));
vi.mock("@repo/platform/engine/modules/git/provider", () => ({
  gitRepository: () => ({ assertAccess: async () => {}, branch: async () => ({ name: "main", sha: "c".repeat(40) }) }),
}));

const { readShipFile } = await import("../../../src/modules/ship/ship-apps");
const { GitHubApiError } = await import("@repo/platform/engine/modules/github/github.error");

const location = { owner: "acme", repo: "ship-apps", branch: "main", path: "apps" };
const ctx = {} as never;

describe("readShipFile", () => {
  it("reads the file at the branch head commit", async () => {
    getFile.mockResolvedValueOnce({ context: ctx, data: { content: "port: 8080\n" } });
    const r = await readShipFile(ctx, location, "apps/demo/dev/hello/values.yaml");
    expect(r).toMatchObject({ baseSha: "c".repeat(40), content: "port: 8080\n" });
    expect(getFile).toHaveBeenLastCalledWith(ctx, expect.objectContaining({ branch: "c".repeat(40), file: "apps/demo/dev/hello/values.yaml" }));
  });

  it("maps GitHub's 404 for a missing service to SHIP_SERVICE_NOT_FOUND", async () => {
    getFile.mockRejectedValueOnce(new GitHubApiError(404, "Not Found", new Headers()));
    await expect(readShipFile(ctx, location, "apps/demo/prod/hello/values.yaml"))
      .rejects.toMatchObject({ statusCode: 404, code: "SHIP_SERVICE_NOT_FOUND" });
  });

  it("passes other failures through", async () => {
    getFile.mockRejectedValueOnce(new GitHubApiError(502, "Bad Gateway", new Headers()));
    await expect(readShipFile(ctx, location, "apps/x/dev/y/values.yaml")).rejects.toBeInstanceOf(GitHubApiError);
  });
});
