import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { giteaReader } from "@repo/platform/engine/modules/gitea/repository";
import { newRepositoryHookKey, webhookScope } from "@repo/platform/engine/modules/git/webhook-keys";
import { seedOrg, seedProject } from "../../helpers/seed";
import { giteaWebhookProvider } from "../../../src/modules/gitea/gitea.webhook";

it("pins a tree to its requested commit and rejects contradictory revisions or missing pages", async () => {
  const ref = { provider: "gitea", namespace: "@git.example/team", name: "app" };
  const sha = "a".repeat(40);
  const request = vi
    .fn()
    .mockResolvedValueOnce({ sha: "b".repeat(40) })
    .mockResolvedValueOnce({ tree: [], page: 1, truncated: true })
    .mockResolvedValueOnce({ tree: [], page: 1, truncated: false, total_count: 2 })
    .mockResolvedValueOnce({ tree: [{ path: "app", type: "tree" }], page: 1, truncated: true })
    .mockResolvedValueOnce({
      tree: [{ path: "app/index.js", type: "blob" }],
      page: 2,
      truncated: false,
      total_count: 2,
    });
  const source = giteaReader(request, ref);
  const invalid = { code: "GITEA_RESPONSE_INVALID" };
  await expect(source.revision(sha)).rejects.toMatchObject(invalid);
  await expect(source.tree(sha)).rejects.toMatchObject(invalid);
  await expect(source.tree(sha)).rejects.toMatchObject(invalid);
  await expect(source.tree(sha)).resolves.toEqual([
    { path: "app", type: "dir" },
    { path: "app/index.js", type: "file" },
  ]);
  expect(request.mock.calls.at(-1)?.[0]).toBe("repos/team/app/git/trees/" + sha);
});

it("verifies the exact Gitea body against the key belonging to its repository and instance", async () => {
  const { organizationId } = await seedOrg();
  const ref = { provider: "gitea", namespace: "@git.example/team", name: "app" };
  const { key, sealed } = await newRepositoryHookKey(webhookScope(organizationId, ref));
  await seedProject(organizationId, {
    gitProvider: ref.provider,
    gitOwner: ref.namespace,
    gitRepo: ref.name,
    webhookSecret: sealed,
  });
  const push = (origin: string) =>
    JSON.stringify({
      repository: { full_name: "team/app", html_url: origin + "/team/app" },
      ref: "refs/heads/main",
      after: "a".repeat(40),
    });
  const first = push("https://git.example");
  const second = push("https://other.example");
  const headers = (raw: string) => ({
    "x-gitea-signature": createHmac("sha256", key).update(raw).digest("hex"),
  });
  expect(await giteaWebhookProvider.verify(first, headers(first))).toEqual({
    valid: true,
    organizationIds: [organizationId],
  });
  expect((await giteaWebhookProvider.verify(first + " ", headers(first))).valid).toBe(false);
  expect((await giteaWebhookProvider.verify(second, headers(second))).valid).toBe(false);
});
