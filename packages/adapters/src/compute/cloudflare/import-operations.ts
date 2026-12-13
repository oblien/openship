import { ConflictError, type ProviderImport } from "@repo/core";
import { cloudflareFetch } from "../../cloudflare-api";
import { workerReaders, managedScript } from "./workers/scripts";
import type { ProviderOperation } from "../provider-import";

interface Version {
  id: string;
  number?: number;
  metadata?: { created_on?: string };
}
interface PagesDeployment {
  id: string;
  environment: string;
  latest_stage?: { stage?: string; name?: string; status?: string };
  created_on?: string;
}

export async function cloudflareImportOperations(
  base: string,
  token: string,
  link: ProviderImport,
): Promise<ProviderOperation[]> {
  if (!link.revision || !/^[a-z0-9_-]{1,255}$/i.test(link.name)) return [];
  const target = link.name;
  const slug = encodeURIComponent(target);
  if (link.kind === "pages") {
    const path = base + "/pages/projects/" + slug + "/deployments";
    const items = await cloudflareFetch<PagesDeployment[]>(
      token,
      path + "?env=production&per_page=25",
    );
    const choices = items.flatMap((d) =>
      d.id !== link.revision &&
      d.environment === "production" &&
      d.latest_stage?.status === "success" &&
      /^[a-z0-9_-]+$/i.test(d.id)
        ? [{ id: d.id, detail: d.created_on }]
        : [],
    );
    if (!choices.length) return [];
    return [
      {
        control: { kind: "release", target, current: link.revision, choices },
        state: link.revision,
        apply: async (value) => {
          await cloudflareFetch(token, path + "/" + encodeURIComponent(value!) + "/rollback", {
            method: "POST",
          });
        },
      },
    ];
  }
  if (link.kind !== "worker" || link.id === link.name) return [];
  const worker = workerReaders(token, base, target);
  const { path } = worker;
  if (link.managed || managedScript((await worker.settings()).tags))
    throw new ConflictError("This Worker is managed by OpenShip.");
  const [versions, deployments] = await Promise.all([
    cloudflareFetch<{ items: Version[] }>(token, path + "/versions?deployable=true"),
    worker.deployments(),
  ]);
  const active = deployments.deployments[0];
  if (!active || active.id !== link.revision) throw new ConflictError("Refresh the Worker.");
  // A single-version deployment would discard a gradual traffic split.
  if (active.versions?.length !== 1 || active.versions[0]?.percentage !== 100) return [];
  const current = active.versions[0].version_id;
  const choices = versions.items.flatMap((v) =>
    v.id !== current && /^[a-z0-9_-]+$/i.test(v.id)
      ? [
          {
            id: v.id,
            detail: [v.number && "v" + v.number, v.metadata?.created_on]
              .filter(Boolean)
              .join(" · "),
          },
        ]
      : [],
  );
  if (!choices.length) return [];
  return [
    {
      control: { kind: "release", target, current, choices },
      state: active.id,
      apply: async (value) => {
        await cloudflareFetch(token, path + "/deployments", {
          method: "POST",
          body: JSON.stringify({
            strategy: "percentage",
            versions: [{ version_id: value, percentage: 100 }],
          }),
        });
      },
    },
  ];
}
