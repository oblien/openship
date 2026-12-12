import { DEFAULT_GIT_PROVIDER, hasProjectRepository } from "@repo/core";
import type { Project } from "@/constants/mock";
import { encodeLocalSlug, encodeProjectSlug, encodeRepoSlug } from "@/utils/repoSlug";

type DraftSource = Pick<Project,
  "id" | "gitProvider" | "gitOwner" | "gitRepo" | "localPath" | "isApp" |
  "appTemplateId" | "releaseSource" | "awsRelease"
>;

/** The grid and the dedicated draft page must resume the same saved session. */
export function draftLinks(project: DraftSource) {
  const { id, isApp, appTemplateId, localPath, gitOwner, gitRepo, gitProvider } = project;
  if (isApp && appTemplateId) {
    const install = `/apps/new/${encodeURIComponent(appTemplateId)}?projectId=${encodeURIComponent(id)}`;
    return { hasSource: true, edit: install, review: install };
  }

  const repo = hasProjectRepository(project);
  const compose = project.awsRelease?.kind === "compose" && project.awsRelease.compose;
  const hasSource = Boolean(repo || localPath || isApp || project.releaseSource || compose);
  const slug = repo && gitOwner && gitRepo
    ? encodeRepoSlug(gitOwner, gitRepo, gitProvider ?? DEFAULT_GIT_PROVIDER)
    : localPath ? encodeLocalSlug(localPath) : encodeProjectSlug(id);
  const edit = `/deploy/${slug}?projectId=${encodeURIComponent(id)}&mode=config`;

  // Review hydrates the saved services, routes and environment by project ID.
  // Opening a repository or folder slug here would run fresh source detection.
  return { hasSource, edit, review: hasSource ? `/deploy/${encodeProjectSlug(id)}` : edit };
}
