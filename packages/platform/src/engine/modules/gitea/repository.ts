import { AppError, GITEA_PROVIDER, normalizeRepoPath, type GitRepositoryRef } from "@repo/core";
import { instanceProject, isInstanceStatus, type InstanceRequest } from "../git/instance-client";
import type { InstanceRepositoryReader } from "../git/instance-repository";

export function giteaRepositoryPath(ref: GitRepositoryRef) {
  return "repos/" + instanceProject(GITEA_PROVIDER, ref).path;
}

interface Entry {
  name: string;
  path: string;
  sha: string;
  size: number;
  type: string;
  encoding?: string;
  content?: string;
}
interface Branch {
  name: string;
  protected: boolean;
  commit: { id: string };
}
interface Commit {
  sha: string;
  html_url: string;
  commit: { message: string; author: { name: string; date: string } };
  author: { avatar_url: string } | null;
}

export function giteaReader(api: InstanceRequest, ref: GitRepositoryRef): InstanceRepositoryReader {
  const base = giteaRepositoryPath(ref);
  const { web } = instanceProject(GITEA_PROVIDER, ref);
  const request = <T>(suffix: string, params?: Record<string, string>, signal?: AbortSignal) =>
    api<T>(base + suffix, params, { signal });
  function encodePath(path: string) {
    if (normalizeRepoPath(path) !== path) throw new AppError("Invalid repository path", 400);
    return path.split("/").map(encodeURIComponent).join("/");
  }
  function segment(value: string) {
    if (!value || value === "." || value === "..")
      throw new AppError("Invalid repository revision", 400);
    return encodeURIComponent(value);
  }
  const commitOptions = { stat: "false", verification: "false", files: "false" };
  const invalidResponse = () =>
    new AppError(
      "Gitea returned incomplete or inconsistent repository data.",
      502,
      "GITEA_RESPONSE_INVALID",
    );
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  async function getCommit(rev: string, signal?: AbortSignal) {
    const row = await request<Commit>("/git/commits/" + segment(rev), commitOptions, signal);
    if (
      !fullSha.test(row?.sha) ||
      (fullSha.test(rev) && row.sha.toLowerCase() !== rev.toLowerCase())
    )
      throw invalidResponse();
    return row;
  }
  const branchInfo = (row: Branch) => ({
    name: row.name,
    protected: row.protected,
    sha: row.commit.id,
  });
  const getBranch = (name: string) => request<Branch>("/branches/" + segment(name));
  async function nullable<T>(read: () => Promise<T>) {
    try {
      return await read();
    } catch (error) {
      if (isInstanceStatus(error, 404)) return null;
      throw error;
    }
  }
  return {
    async branches(page = 1) {
      const perPage = 30;
      const rows = await request<Branch[]>("/branches", {
        page: String(page),
        limit: String(perPage),
      });
      return { branches: rows.map(branchInfo), page, perPage, hasMore: rows.length === perPage };
    },
    branch: (name) => nullable(async () => branchInfo(await getBranch(name))),
    head: async (name) => (await getBranch(name)).commit.id,
    revision: async (rev) => (await getCommit(rev)).sha,
    commit: (rev) =>
      nullable(async () => {
        const row = await getCommit(rev);
        return { sha: row.sha, message: row.commit.message };
      }),
    async commits(branch, limit = 20) {
      const rows = await request<Commit[]>("/commits", {
        ...commitOptions,
        sha: branch,
        limit: String(Math.min(100, Math.max(1, limit))),
      });
      return rows.map((row) => ({
        sha: row.sha,
        message: row.commit.message,
        author: row.commit.author.name,
        authorAvatar: row.author?.avatar_url ?? "",
        date: row.commit.author.date,
        url: web + "/commit/" + segment(row.sha),
      }));
    },
    // Gitea's compare API lists commits without a complete changed-file set.
    // The shared push dispatcher performs a full build when a comparison is unavailable.
    async compare() {
      return null;
    },
    async files(path = "", branch, signal) {
      const rows = await request<Entry[]>(
        "/contents" + (path ? "/" + encodePath(path) : ""),
        branch ? { ref: branch } : {},
        signal,
      );
      if (!Array.isArray(rows)) throw new AppError("Repository directory not found", 404);
      return rows.map((row) => ({
        name: row.name,
        path: row.path,
        sha: row.sha,
        size: row.size,
        type: row.type === "dir" ? "dir" : "file",
        download_url: null,
      }));
    },
    async file(path, branch, signal) {
      const row = await request<Entry>(
        "/contents/" + encodePath(path),
        branch ? { ref: branch } : {},
        signal,
      );
      if (row.type !== "file" || row.encoding !== "base64" || typeof row.content !== "string")
        throw new AppError("Repository file content is unavailable", 404);
      return {
        sha: row.sha,
        size: row.size,
        content: Buffer.from(row.content, "base64").toString("utf8"),
      };
    },
    async tree(branch, options) {
      const sha =
        branch && fullSha.test(branch)
          ? branch
          : (await getCommit(branch ?? "HEAD", options?.signal)).sha;
      const rows: Array<{ path: string; type: "file" | "dir" }> = [];
      for (let page = 1; page <= 100; page++) {
        const data = await request<{
          tree: Array<{ path: string; type: string }>;
          truncated: boolean;
          page?: number;
          total_count?: number;
        }>(
          "/git/trees/" + segment(sha),
          { recursive: "true", per_page: "1000", page: String(page) },
          options?.signal,
        );
        if (
          !Array.isArray(data?.tree) ||
          typeof data.truncated !== "boolean" ||
          (data.page !== undefined && data.page !== page) ||
          (data.truncated && !data.tree.length)
        )
          throw invalidResponse();
        for (const entry of data.tree) {
          if (!entry.path || normalizeRepoPath(entry.path) !== entry.path) throw invalidResponse();
          rows.push({ path: entry.path, type: entry.type === "tree" ? "dir" : "file" });
        }
        if (!data.truncated) {
          if (data.total_count !== undefined && data.total_count !== rows.length)
            throw invalidResponse();
          return rows;
        }
      }
      throw new AppError("Repository tree exceeded the page limit.", 422);
    },
    async fileUrl(path, branch) {
      return web + "/src/commit/" + segment((await getCommit(branch)).sha) + "/" + encodePath(path);
    },
  };
}
