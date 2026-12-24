import { AppError, GITEA_PROVIDER } from "@repo/core";
import { createInstanceProvider } from "../instance-provider";
import { allPages, instanceProject, instanceRef } from "../instance-client";
import { giteaReader, giteaRepositoryPath } from "../../gitea/repository";
import { giteaHooks } from "../../gitea/webhooks";

interface Repository {
  id: number;
  name: string;
  owner: { login: string };
  description: string;
  private: boolean;
  internal: boolean;
  default_branch: string;
  ssh_url: string;
  language: string;
  size: number;
  watchers_count: number;
  stars_count: number;
  forks_count: number;
  created_at: string;
  updated_at: string;
}

export const giteaProvider = createInstanceProvider({
  definition: GITEA_PROVIDER,
  async cloneUsername(request) {
    const { login } = await request<{ login: string }>("user");
    if (typeof login !== "string" || !/^[A-Za-z0-9_.-]{1,255}$/.test(login))
      throw new AppError("Gitea returned an invalid username.", 502);
    return login;
  },
  async list(request, connection) {
    const rows = await allPages(
      (page) => request<Repository[]>("user/repos", { page, limit: "50" }),
      { untilEmpty: true },
    );
    return rows.map((row) => {
      const ref = instanceRef(GITEA_PROVIDER, connection.origin, row.owner.login, row.name);
      return {
        full_name: ref.namespace + "/" + ref.name,
        name: ref.name,
        owner: ref.namespace,
        html_url: instanceProject(GITEA_PROVIDER, ref).web,
        description: row.description,
        private: row.private || row.internal,
        visibility: row.private ? "private" : row.internal ? "internal" : "public",
        default_branch: row.default_branch,
        language: row.language,
        size: row.size,
        watchers: row.watchers_count,
        stars: row.stars_count,
        forks: row.forks_count,
        license: null,
        created_at: row.created_at,
        updated_at: row.updated_at,
        pushed_at: row.updated_at,
        source: connection.source,
      };
    });
  },
  async info(request, ref) {
    const row = await request<Repository>(giteaRepositoryPath(ref));
    const { web } = instanceProject(GITEA_PROVIDER, ref, {
      path: row.owner?.login ? row.owner.login + "/" + row.name : "",
      name: row.name,
    });
    return {
      id: row.id,
      name: row.name,
      full_name: ref.namespace + "/" + ref.name,
      private: row.private || row.internal,
      owner: ref.namespace,
      default_branch: row.default_branch,
      clone_url: web + ".git",
      html_url: web,
      ssh_url: row.ssh_url,
    };
  },
  reader: giteaReader,
  hooks: giteaHooks,
});
