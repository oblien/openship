import { GITLAB_PROVIDER } from "@repo/core";
import { createInstanceProvider } from "../instance-provider";
import { allPages, instanceProject } from "../instance-client";
import { getGitLabProject, listGitLabProjects, summary } from "../../gitlab/client";
import { gitlabReader } from "../../gitlab/repository";
import { projectHooks } from "../../gitlab/webhooks";

export const gitlabProvider = createInstanceProvider({
  definition: GITLAB_PROVIDER,
  async list(request, connection) {
    const rows = await allPages((page) => listGitLabProjects(request, page));
    return rows
      .filter((row) => !row.marked_for_deletion_on)
      .map((row) => summary(row, connection.source, connection.origin));
  },
  async info(request, ref) {
    const row = await getGitLabProject(request, ref);
    const { origin, web, path } = instanceProject(GITLAB_PROVIDER, ref, {
      path: row.path_with_namespace,
      name: row.path,
    });
    return {
      id: row.id,
      name: row.path,
      full_name: ref.namespace + "/" + ref.name,
      private: row.visibility !== "public",
      owner: ref.namespace,
      default_branch: row.default_branch ?? "",
      clone_url: web + ".git",
      html_url: web,
      ssh_url: row.ssh_url_to_repo ?? "git@" + new URL(origin).hostname + ":" + path + ".git",
    };
  },
  reader: gitlabReader,
  hooks: projectHooks,
});