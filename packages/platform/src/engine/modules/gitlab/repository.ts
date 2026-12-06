import { GITLAB_PROVIDER, type GitRepositoryRef } from "@repo/core";
import {
  allPages,
  instanceProject,
  isInstanceStatus,
  type InstanceRequest,
} from "../git/instance-client";
import type { InstanceRepositoryReader } from "../git/instance-repository";
import { segment } from "./client";

interface TreeEntry {
  id: string;
  name: string;
  path: string;
  type: "blob" | "tree" | "commit";
}
interface Commit {
  id: string;
  message: string;
  author_name: string;
  committed_date: string;
  web_url: string;
}
interface Branch {
  name: string;
  protected: boolean;
  commit: Commit;
}

export function gitlabReader(
  api: InstanceRequest,
  ref: GitRepositoryRef,
): InstanceRepositoryReader {
  const { path, web } = instanceProject(GITLAB_PROVIDER, ref);
  const base = "projects/" + segment(path);
  function request<T>(suffix: string, params?: Record<string, string>, signal?: AbortSignal) {
    return api<T>(base + suffix, params, { signal });
  }
  async function entries(path: string, branch?: string, recursive = false, signal?: AbortSignal) {
    return (
      await allPages((page) =>
        request<TreeEntry[]>(
          "/repository/tree",
          {
            path,
            ...(branch ? { ref: branch } : {}),
            recursive: String(recursive),
            page,
            per_page: "100",
          },
          signal,
        ),
      )
    ).map((row) => ({
      name: row.name,
      path: row.path,
      sha: row.id,
      size: 0,
      download_url: null,
      type: row.type === "tree" ? ("dir" as const) : ("file" as const),
    }));
  }
  async function file(path: string, branch?: string, signal?: AbortSignal) {
    const row = await request<{ blob_id: string; size: number; content: string }>(
      "/repository/files/" + segment(path),
      { ref: branch ?? "HEAD" },
      signal,
    );
    return {
      sha: row.blob_id,
      size: row.size,
      content: Buffer.from(row.content, "base64").toString("utf8"),
    };
  }
  async function branches(page = 1) {
    const rows = await request<Branch[]>("/repository/branches", {
      page: String(page),
      per_page: "100",
    });
    return {
      branches: rows.map((row) => ({
        name: row.name,
        protected: row.protected,
        sha: row.commit.id,
      })),
      page,
      perPage: 100,
      hasMore: rows.length === 100,
    };
  }
  const getCommit = (revision: string) =>
    request<Commit>("/repository/commits/" + segment(revision));
  async function commit(revision: string) {
    try {
      const row = await getCommit(revision);
      return { sha: row.id, message: row.message };
    } catch (error) {
      if (isInstanceStatus(error, 404)) return null;
      throw error;
    }
  }
  return {
    file,
    branches,
    commit,
    async branch(name) {
      try {
        const row = await request<Branch>("/repository/branches/" + segment(name));
        return { name: row.name, protected: row.protected, sha: row.commit.id };
      } catch (error) {
        if (isInstanceStatus(error, 404)) return null;
        throw error;
      }
    },
    async head(name) {
      return (await request<Branch>("/repository/branches/" + segment(name))).commit.id;
    },
    async revision(ref) {
      return (await getCommit(ref)).id;
    },
    async commits(branch, limit = 20) {
      return (
        await request<Commit[]>("/repository/commits", {
          ref_name: branch,
          per_page: String(Math.min(100, Math.max(1, limit))),
        })
      ).map((row) => ({
        sha: row.id,
        message: row.message,
        author: row.author_name,
        authorAvatar: "",
        date: row.committed_date,
        url: web + "/-/commit/" + segment(row.id),
      }));
    },
    async compare(base, head) {
      try {
        const data = await request<{
          compare_timeout?: boolean;
          diffs: Array<{
            old_path: string;
            new_path: string;
            collapsed?: boolean;
            too_large?: boolean;
          }>;
        }>("/repository/compare", { from: base, to: head, straight: "true" });
        return {
          files: [...new Set(data.diffs.flatMap((row) => [row.old_path, row.new_path]))],
          truncated:
            !!data.compare_timeout ||
            data.diffs.length >= 1000 ||
            data.diffs.some((d) => d.collapsed || d.too_large),
        };
      } catch (error) {
        // GitLab can discard the previous revision after a force push. The
        // shared deployment pipeline falls back to a full rebuild in that case.
        if (isInstanceStatus(error, 404)) return null;
        throw error;
      }
    },
    files: (path, branch, signal) => entries(path, branch, false, signal),
    tree: (branch, options) => entries("", branch, true, options?.signal),
    async fileUrl(path, branch) {
      return web + "/-/blob/" + segment(branch) + "/" + path.split("/").map(segment).join("/");
    },
  };
}
