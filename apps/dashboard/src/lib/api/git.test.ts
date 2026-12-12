import { afterEach, expect, it, vi } from "vitest";
import { githubApi } from "./github";
import { api } from "./client";
import { authorizedGitNamespaces } from "./git";

afterEach(() => vi.restoreAllMocks());

it("keeps other providers in the authorization presets when an instance is offline", async () => {
  vi.spyOn(githubApi, "getUserHome").mockResolvedValue({ accounts: [{ login: "acme" }] });
  vi.spyOn(api, "get").mockImplementation(async (path) => {
    if (path === "/git/gitea/repos") throw new Error("Instance is offline");
    return { data: [{ owner: "@git.example.com/team" }] };
  });
  expect(await authorizedGitNamespaces()).toEqual([
    { provider: "github", namespace: "acme" },
    { provider: "gitlab", namespace: "@git.example.com/team" },
  ]);
});
