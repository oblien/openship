import { AppError } from "@repo/core";
import { cloudflareFetch, cloudflareList, cloudflareRequest } from "../../../cloudflare-api";
import type { WorkerAlias } from "./index";

interface Script {
  id: string;
  tag?: string;
  tags?: string[];
  etag?: string;
  modified_on?: string;
  has_assets?: boolean;
}

export interface WorkerDeployment {
  id: string;
  created_on?: string;
  versions: { version_id: string; percentage: number }[];
  annotations?: Record<string, string>;
}

export type WorkerBinding = {
  name: string;
  type: string;
  id?: string;
  namespace_id?: string;
  bucket_name?: string;
  jurisdiction?: string;
  queue_name?: string;
};

interface Settings {
  tags?: string[];
  bindings?: WorkerBinding[];
  migration_tag?: string;
  tail_consumers?: unknown[];
  limits?: unknown;
  placement?: { mode?: string };
  logpush?: boolean;
}

export function managedScript(tags?: string[]) {
  if (tags === undefined) return false;
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string"))
    throw new AppError("Could not verify Worker ownership.", 502);
  return tags.some((tag) => tag.startsWith("openship-"));
}

// Cloudflare calls the script name "id" and the stable script ID "tag".
// Keep the stable ID for imports and the name for every script endpoint.
export async function listWorkerScripts(token: string, base: string) {
  const items = [];
  for (let page = 1; page <= 100; page++) {
    const { result, result_info: info } = await cloudflareRequest<Script[]>(
      token, base + "/workers/scripts?per_page=100&page=" + page,
    );
    if (!Array.isArray(result)) throw new AppError("Invalid Workers inventory.", 502);
    for (const script of result) {
      if (typeof script.id !== "string" || !script.id.trim() ||
          (script.tag !== undefined && typeof script.tag !== "string"))
        throw new AppError("Invalid Worker identifier.", 502);
      items.push({
        id: script.tag || script.id,
        name: script.id,
        managed: managedScript(script.tags),
        hasAssets: script.has_assets === true,
        revision: script.modified_on || script.etag,
      });
    }
    // Some accounts return one complete array without pagination metadata.
    const more = info?.total_pages !== undefined && page < info.total_pages;
    if (!more && items.length >= (info?.total_count ?? 0)) return items;
    if (!result.length) break;
  }
  throw new AppError("The Workers inventory is incomplete.", 502);
}

export function workerDeployments(token: string, path: string) {
  return cloudflareFetch<{ deployments: WorkerDeployment[] }>(token, path + "/deployments");
}

// Import may tolerate missing metadata. Replacement requires every read.
export function workerReaders(token: string, base: string, name: string) {
  const slug = encodeURIComponent(name);
  const path = base + "/workers/scripts/" + slug;
  return {
    path,
    settings: () => cloudflareFetch<Settings>(token, path + "/settings"),
    deployments: () => workerDeployments(token, path),
    subdomain: () => cloudflareFetch<{ enabled: boolean; previews_enabled: boolean }>(token, path + "/subdomain"),
    domains: () => cloudflareList<WorkerAlias>(token, base + "/workers/domains?service=" + slug),
  };
}
