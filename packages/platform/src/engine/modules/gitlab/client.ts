import { AppError, GITLAB_PROVIDER, type GitRepositoryRef } from "@repo/core";
import type { GitRepositorySummary } from "@repo/contracts";
import {
  instanceRequest,
  instanceProject,
  instanceRef,
  type InstanceRequest,
} from "../git/instance-client";

export interface GitLabProject {
  id: number;
  path: string;
  path_with_namespace: string;
  namespace: { full_path: string };
  description: string | null;
  default_branch: string | null;
  marked_for_deletion_on?: string | null;
  visibility: string;
  web_url: string;
  ssh_url_to_repo?: string;
  forks_count: number;
  star_count: number;
  created_at: string;
  last_activity_at: string;
}

export function segment(value: string) {
  if (!value || value === "." || value === "..") throw new AppError("Invalid GitLab path", 400);
  return encodeURIComponent(value);
}

export function gitlabRequest<T>(path: string, token?: string, params?: Record<string, string>) {
  return instanceRequest(GITLAB_PROVIDER, {
    origin: GITLAB_PROVIDER.webBaseUrl,
    token,
    source: "token",
  })<T>(path, params);
}

export function verifyGitLabToken(token: string, origin: string = GITLAB_PROVIDER.webBaseUrl) {
  return instanceRequest(GITLAB_PROVIDER, { origin, token, source: "token" })("projects", {
    membership: "true",
    per_page: "1",
  });
}

export function getGitLabProject(request: InstanceRequest, ref: GitRepositoryRef) {
  return request<GitLabProject>("projects/" + segment(instanceProject(GITLAB_PROVIDER, ref).path));
}

export function listGitLabProjects(request: InstanceRequest, page: string) {
  return request<GitLabProject[]>("projects", {
    membership: "true",
    page,
    per_page: "100",
    order_by: "id",
    sort: "asc",
  });
}

export function summary(
  project: GitLabProject,
  source: "cli" | "token",
  origin: string,
): GitRepositorySummary {
  const ref = instanceRef(GITLAB_PROVIDER, origin, project.namespace.full_path, project.path);
  return {
    full_name: ref.namespace + "/" + ref.name,
    name: project.path,
    owner: ref.namespace,
    description: project.description,
    html_url: instanceProject(GITLAB_PROVIDER, ref).web,
    private: project.visibility !== "public",
    visibility: project.visibility,
    default_branch: project.default_branch ?? "",
    language: null,
    size: 0,
    watchers: 0,
    stars: project.star_count,
    forks: project.forks_count,
    license: null,
    created_at: project.created_at,
    updated_at: project.last_activity_at,
    pushed_at: project.last_activity_at,
    source,
  };
}
