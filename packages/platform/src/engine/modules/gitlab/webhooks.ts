import { AppError, GITLAB_PROVIDER, type GitRepositoryRef } from "@repo/core";
import { allPages, instanceProject } from "../git/instance-client";
import { instanceHooks } from "../git/instance-hooks";
import { segment } from "./client";

interface Hook {
  id: number;
  name: string;
  url: string;
}
const hookName = (scope: string) => "OpenShip " + scope.slice(0, 24);

export function projectHooks(org: string, ref: GitRepositoryRef, authorize: () => Promise<void>) {
  const { origin, path } = instanceProject(GITLAB_PROVIDER, ref);
  const hooks = "projects/" + segment(path) + "/hooks";
  return instanceHooks(GITLAB_PROVIDER, org, ref, authorize, {
    async listOwned(request, scope) {
      const rows = await allPages((page) => request<Hook[]>(hooks, { page, per_page: "100" }));
      return rows.filter((row) => row.name === hookName(scope));
    },
    async register(request, scope, existing, url, key) {
      if (origin !== GITLAB_PROVIDER.webBaseUrl) {
        const { version } = await request<{ version: string }>("version");
        const [major, minor] = version.split(".").map(Number);
        if (!(major > 19 || (major === 19 && minor >= 1)))
          throw new AppError(
            "GitLab 19.1 or newer is required for signed push deployments.",
            422,
            "GIT_CAPABILITY_UNAVAILABLE",
          );
      }
      return request<Hook>(
        existing ? hooks + "/" + existing.id : hooks,
        {},
        {
          method: existing ? "PUT" : "POST",
          body: JSON.stringify({
            name: hookName(scope),
            signing_token: "whsec_" + key,
            url,
            push_events: true,
            enable_ssl_verification: true,
          }),
        },
      );
    },
    setActive: (request, hook, active) =>
      request(
        hooks + "/" + hook.id,
        {},
        { method: "PUT", body: JSON.stringify({ url: hook.url, push_events: active }) },
      ),
    delete: (request, hook) => request(hooks + "/" + hook.id, {}, { method: "DELETE" }),
  });
}