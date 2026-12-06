import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { newRepositoryHookKey, webhookScope } from "@repo/platform/engine/modules/git/webhook-keys";
import { seedOrg, seedProject } from "../../helpers/seed";
import { giteaWebhookProvider } from "../../../src/modules/gitea/gitea.webhook";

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
