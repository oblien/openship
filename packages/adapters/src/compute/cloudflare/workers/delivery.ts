import { AppError } from "@repo/core";
import type { DeliveryTopology } from "@repo/contracts";
import { cloudflareFetch } from "../../../cloudflare-api";
import { assertWorkerPausable, assertWorkerUnchanged } from "./events";
import { workerDeployments } from "./scripts";
import type { WorkerTransport } from "./index";

type Release = { project: string; kind: "static" | "node"; url: string };

const changed = () =>
  new AppError(
    "The Worker deployment changed. Refresh before retrying.",
    409,
    "HOSTING_RELEASE_MISMATCH",
  );
const pauseMarker = "OpenShip paused this Worker. Restore version ";

// A Worker Custom Domain cannot be turned off independently of preview routing.
// Send all traffic, including asset requests, to a temporary 503 version. The
// original version retains its code, assets and bindings for an exact resume.
async function pauseVersion(token: string, path: string) {
  const body = new FormData();
  body.set(
    "metadata",
    JSON.stringify({
      main_module: "paused.mjs",
      compatibility_date: "2025-09-01",
      keep_bindings: ["secret_text"],
    }),
  );
  const source =
    'export default {fetch(){return new Response("Service Unavailable", {status:503,headers:{"Cache-Control":"no-store"}})}}';
  body.append(
    "paused.mjs",
    new Blob([source], { type: "application/javascript+module" }),
    "paused.mjs",
  );
  const version = await cloudflareFetch<{ id: string }>(token, path + "/versions", {
    method: "POST",
    body,
  });
  if (!version?.id) throw changed();
  return version.id;
}

export async function currentDeployment(token: string, path: string) {
  const { deployments } = await workerDeployments(token, path);
  const current = deployments?.[0];
  if (!current?.id || !current.versions?.length) throw changed();
  const message = current.annotations?.["workers/message"];
  const restore = message?.startsWith(pauseMarker) ? message.slice(pauseMarker.length) : null;
  if (restore && deployments[1]?.versions?.[0]?.version_id !== restore) throw changed();
  return { current, restore };
}

// Script tags establish ownership, but a rollback or split deployment can
// change the code serving traffic without changing the script's settings.
export async function servingVersion(
  api: WorkerTransport,
  id: string,
  revision: string,
  pinned?: string,
) {
  const { current } = await currentDeployment(api.token, api.script(id));
  const [route] = current.versions;
  if (current.versions.length !== 1 || route?.percentage !== 100 || !route.version_id)
    throw new AppError(
      "Confirm a single Worker version serves all traffic in Cloudflare.",
      409,
      "HOSTING_RELEASE_MISMATCH",
    );
  const versionId = route.version_id;
  if (pinned) {
    if (versionId !== pinned) throw changed();
    return versionId;
  }
  // The script PUT may lose its reply. Resolve the version from the active
  // deployment and prove it belongs to this upload before saving its ID.
  const version = await cloudflareFetch<{ id: string; annotations?: Record<string, string> }>(
    api.token,
    "/accounts/" +
      api.account +
      "/workers/workers/" +
      api.name(id) +
      "/versions/" +
      encodeURIComponent(versionId),
  );
  if (version?.id !== versionId || version.annotations?.["workers/tag"] !== revision)
    throw new AppError(
      "Cloudflare could not confirm the uploaded Worker version. Check deployments before retrying.",
      409,
      "HOSTING_RELEASE_MISMATCH",
    );
  return versionId;
}

export function workerDelivery(
  api: WorkerTransport,
  key: (project: string) => string,
  active: (id: string, domain: string) => Promise<string[]>,
  routing: (id: string, domain: string) => Promise<{ aliases: string[] }>,
  writable: (project: string) => Promise<void> | undefined,
) {
  const { token, script } = api;
  return {
    async setEnabled(release: Release, enabled: boolean) {
      await writable(release.project);
      const id = key(release.project);
      const path = script(id);
      const tags = await active(id, new URL(release.url).hostname);
      if (!enabled) await assertWorkerPausable(token, path, tags);
      const { current, restore } = await currentDeployment(token, path);
      if (current.versions.length !== 1 || current.versions[0].percentage !== 100)
        throw new AppError(
          "Finish the gradual deployment in Cloudflare before changing access.",
          409,
        );
      if (enabled === !restore) return { pending: false };
      const prior = current.versions[0].version_id;
      const target = restore ?? (await pauseVersion(token, path));
      if ((await currentDeployment(token, path)).current.id !== current.id) throw changed();
      if (!enabled) {
        // Schedules and tags can change independently of the active version.
        await assertWorkerUnchanged(api, id, tags);
        await assertWorkerPausable(token, path, tags);
      }
      await cloudflareFetch(token, path + "/deployments", {
        method: "POST",
        body: JSON.stringify({
          strategy: "percentage",
          versions: [{ version_id: target, percentage: 100 }],
          annotations: {
            "workers/message": enabled ? "OpenShip resumed this Worker." : pauseMarker + prior,
          },
        }),
      });
      return { pending: true };
    },

    async inspect(release: Release) {
      const id = key(release.project);
      const domain = new URL(release.url).hostname;
      const { aliases } = await routing(id, domain);
      const { restore } = await currentDeployment(token, script(id));
      const state = restore ? "disabled" : "configured";
      const topology: DeliveryTopology = {
        nodes: [
          {
            id: "edge",
            name: "Cloudflare Edge",
            service: "cloudflare",
            state,
            column: 1,
            description: [domain, ...aliases].join(", "),
          },
          {
            id: "worker",
            name: release.kind === "static" ? "Workers Static Assets" : "Cloudflare Workers",
            service: "worker",
            state,
            column: 2,
            description: api.name(id),
          },
        ],
        routes: [{ source: "edge", target: "worker", label: "HTTPS" }],
        warnings: [],
      };
      return { topology, domain, aliases, pending: false };
    },
  };
}
