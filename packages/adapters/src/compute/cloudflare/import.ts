import { cloudflareImportOperations } from "./import-operations";
import { AppError } from "@repo/core";
import { listWorkerScripts, managedScript, workerReaders } from "./workers/scripts";
import { cloudflareFetch, cloudflareList } from "../../cloudflare-api";
import {
  hostnames,
  inspection,
  variableNames,
  type ProviderImportDriver,
} from "../provider-import";

interface PagesProject {
  id: string;
  name: string;
  subdomain?: string;
  domains?: string[];
  production_branch?: string;
  canonical_deployment?: { id?: string; created_on?: string; latest_stage?: { status?: string } };
  deployment_configs?: { production?: { env_vars?: Record<string, unknown> } };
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
      const scripts = await listWorkerScripts(token, base);
      return scripts.map(({ id, name, managed, hasAssets, revision }) => ({
        id,
        name,
        revision,
        status: "Published",
        detail: hasAssets ? "Worker with static assets" : "Worker",
        ...(managed && { managed: true }),
      }));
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
      const worker = workerReaders(token, base, item.name);
      const view = inspection(item, `${consoleUrl}/workers/services/view/${slug}/production`);
      // Route and metadata permissions can be granted separately from Scripts Read.
      const [settings, deployments, subdomain, aliases] = await Promise.allSettled([
        worker.settings(),
        worker.deployments(),
        (async () => {
          if (!(await worker.subdomain()).enabled) return;
          const data = await read<{ subdomain: string }>("/workers/subdomain");
          return `${item.name}.${data.subdomain}.workers.dev`;
        })(),
        worker.domains(),
      ]);
      if (settings.status === "fulfilled") {
        if (managedScript(settings.value.tags)) view.managed = true;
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
