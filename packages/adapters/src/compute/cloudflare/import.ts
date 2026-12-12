import { cloudflareImportOperations } from "./import-operations";
import { AppError, type ProviderResource } from "@repo/core";
import { cloudflareFetch, cloudflareRequest, cloudflareList } from "../../cloudflare-api";
import {
  hostnames,
  inspection,
  variableNames,
  type ProviderImportDriver,
} from "../provider-import";

interface Script {
  id: string;
  tag?: string;
  etag?: string;
  modified_on?: string;
  has_assets?: boolean;
}
interface PagesProject {
  id: string;
  name: string;
  subdomain?: string;
  domains?: string[];
  production_branch?: string;
  canonical_deployment?: { id?: string; created_on?: string; latest_stage?: { status?: string } };
  deployment_configs?: { production?: { env_vars?: Record<string, unknown> } };
}
interface WorkerDeployment {
  id: string;
  created_on?: string;
  versions?: { version_id: string; percentage: number }[];
}

export function cloudflareImports(account: string, token: string): ProviderImportDriver {
  if (!/^[a-f0-9]{32}$/i.test(account))
    throw new AppError(
      "Select a Cloudflare account with Workers enabled.",
      409,
      "IMPORT_CONNECTION",
    );
  const base = `/accounts/${account}`;
  const consoleUrl = `https://dash.cloudflare.com/${account}`;
  const read = <T>(path: string) => cloudflareFetch<T>(token, base + path);
  return {
    account,
    operations: (link)=>cloudflareImportOperations(base,token,link),
    async list(kind) {
      if (kind === "pages") {
        const projects = await cloudflareList<PagesProject>(token, base + "/pages/projects", 10);
        return projects.map((p) => ({
          id: p.id,
          name: p.name,
          status: p.canonical_deployment?.latest_stage?.status ?? "No deployment",
          detail: p.production_branch,
          revision: p.canonical_deployment?.id,
        }));
      }
      if (kind !== "worker") throw new Error("Unsupported Cloudflare resource");
      const scripts: ProviderResource[] = [];
      for (let page = 1; page <= 100; page++) {
        const res = await cloudflareRequest<Script[]>(
          token,
          `${base}/workers/scripts?per_page=100&page=${page}`,
        );
        for (const s of res.result)
          scripts.push({
            id: s.tag || s.id,
            name: s.id,
            status: "Published",
            detail: s.has_assets ? "Worker with static assets" : "Worker",
            revision: s.modified_on || s.etag,
          });
        // Older Workers responses return a single complete, unpaginated array.
        const info = res.result_info;
        const totalPages =
          info?.total_pages ?? (info?.per_page && Math.ceil(info.total_count / info.per_page));
        if (!totalPages || page >= totalPages || !res.result.length) return scripts;
      }
      throw new Error("Workers inventory limit exceeded");
    },
    async inspect(kind, item) {
      if (!/^[a-z0-9_-]{1,255}$/i.test(item.name)) throw new Error("Invalid project name");
      const slug = encodeURIComponent(item.name);
      if (kind === "pages") {
        const p = await read<PagesProject>(`/pages/projects/${slug}`);
        if (p.id !== item.id) throw new Error("Pages project changed");
        const view = inspection(item, `${consoleUrl}/pages/view/${slug}`);
        view.domains = hostnames([...(p.domains ?? []), p.subdomain]);
        view.variables = variableNames(
          Object.keys(p.deployment_configs?.production?.env_vars ?? {}),
        );
        const current = p.canonical_deployment;
        if (current?.id)
          view.releases.push({
            id: current.id,
            createdAt: current.created_on,
            detail: p.production_branch,
          });
        return view;
      }
      if (kind !== "worker") throw new Error("Unsupported Cloudflare resource");
      const path = `/workers/scripts/${slug}`;
      const view = inspection(item, `${consoleUrl}/workers/services/view/${slug}/production`);
      // Route and metadata permissions can be granted separately from Scripts Read.
      const [settings, deployments, subdomain, aliases] = await Promise.allSettled([
        read<{ bindings?: { name?: string; type: string }[] }>(path + "/settings"),
        read<{ deployments: WorkerDeployment[] }>(path + "/deployments"),
        (async () => {
          if (!(await read<{ enabled: boolean }>(path + "/subdomain")).enabled) return;
          const data = await read<{ subdomain: string }>("/workers/subdomain");
          return `${item.name}.${data.subdomain}.workers.dev`;
        })(),
        cloudflareList<{ hostname: string; service: string; environment?: string }>(
          token,
          `${base}/workers/domains?service=${slug}`,
        ),
      ]);
      if (settings.status === "fulfilled") {
        const bindings = settings.value.bindings ?? [];
        view.variables = variableNames(
          bindings
            .filter((b) => ["plain_text", "secret_text", "json"].includes(b.type))
            .map((b) => b.name),
        );
        for (const b of bindings) {
          if (b.name && !view.variables.includes(b.name))
            view.components.push({ name: b.name, detail: b.type });
        }
      } else view.warnings.push("Worker bindings could not be read.");
      if (deployments.status === "fulfilled") {
        view.releases = deployments.value.deployments.slice(0, 20).map((d) => ({
          id: d.id,
          createdAt: d.created_on,
          detail: d.versions
            ?.map((v) => `${v.percentage}% · ${v.version_id.slice(0, 8)}`)
            .join(", "),
        }));
        view.revision = view.releases[0]?.id ?? item.revision;
      } else view.warnings.push("Deployment history could not be read.");
      if (aliases.status === "rejected") view.warnings.push("Custom domains could not be read.");
      if (subdomain.status === "rejected")
        view.warnings.push("The workers.dev address could not be read.");
      view.domains = hostnames([
        ...(aliases.status === "fulfilled"
          ? aliases.value
              .filter(
                (d) =>
                  d.service === item.name && (!d.environment || d.environment === "production"),
              )
              .map((d) => d.hostname)
          : []),
        subdomain.status === "fulfilled" ? subdomain.value : undefined,
      ]);
      return view;
    },
  };
}
