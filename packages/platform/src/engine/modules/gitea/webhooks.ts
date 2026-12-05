import { GITEA_PROVIDER, type GitRepositoryRef } from "@repo/core";
import { allPages } from "../git/instance-client";
import { instanceHooks } from "../git/instance-hooks";
import { giteaRepositoryPath } from "./repository";

interface Hook {
  id: number;
  type: string;
  config: { url: string };
}
export function giteaHooks(org: string, ref: GitRepositoryRef, authorize: () => Promise<void>) {
  const hooks = giteaRepositoryPath(ref) + "/hooks";
  // Gitea has no editable webhook name. Mark our callback with the workspace/repository
  // scope so unrelated hooks (including other OpenShip workspaces) are left alone.
  const marker = "openship_hook";
  return instanceHooks(GITEA_PROVIDER, org, ref, authorize, {
    async listOwned(request, scope) {
      const rows = await allPages((page) => request<Hook[]>(hooks, { page, limit: "50" }), {
        untilEmpty: true,
      });
      return rows
        .filter(
          (row) =>
            row.type === "gitea" &&
            URL.canParse(row.config.url) &&
            new URL(row.config.url).searchParams.get(marker) === scope,
        )
        .map((row) => ({ id: row.id, url: row.config.url }));
    },
    register(request, scope, existing, callback, key) {
      const url = new URL(callback);
      url.searchParams.set(marker, scope);
      return request<Hook>(
        existing ? hooks + "/" + existing.id : hooks,
        {},
        {
          method: existing ? "PATCH" : "POST",
          body: JSON.stringify({
            type: "gitea",
            active: true,
            events: ["push"],
            config: { url: url.href, content_type: "json", secret: key },
          }),
        },
      );
    },
    setActive: (request, hook, active) =>
      request(hooks + "/" + hook.id, {}, { method: "PATCH", body: JSON.stringify({ active }) }),
    delete: (request, hook) => request(hooks + "/" + hook.id, {}, { method: "DELETE" }),
  });
}
