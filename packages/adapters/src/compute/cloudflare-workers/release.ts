import { createHash } from "node:crypto";
import { AppError, isValidCustomHostname, isWildcardHostname } from "@repo/core";
import type { buildCloudflare, CloudflareBuildOutput } from "../cloudflare-build";
import type { ManagedReleaseRequest, SiteDomainChange } from "../managed-release";
import { cloudflareFetch } from "../../cloudflare-api";
import { workerInvocations } from "./analytics";
import { workerDelivery } from "./delivery";
import type { WorkerAlias, WorkerDomainAccess, WorkerTransport } from "./index";

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);
const key = (project: string) => "site-" + digest(project);
const releaseTag = (deploymentId: string) => "openship-rev-" + digest(deploymentId);
const domainTag = (alias: WorkerAlias) =>
  "openship-domain-" + digest(JSON.stringify([alias.id, alias.zone_id, alias.hostname]));
// Cloudflare deprecated the environment field. Some responses omit the
// production default. Never treat another explicit environment as ours.
const production = (alias: WorkerAlias) =>
  alias.environment === undefined || alias.environment === "production";
const conflict = (message: string) => new AppError(message, 409, "HOSTING_DOMAIN_CHANGED");

function workerUpload(
  name: string,
  tags: string[],
  output: CloudflareBuildOutput,
  runtime: Record<string, string>,
  assets?: string,
) {
  const body = new FormData();
  const { mainModule, modules, compatibilityDate, compatibilityFlags, next, vinext } = output;
  if (!mainModule && !assets) throw new AppError("The build produced no Worker or assets.", 400);
  const bindings: { type: string; name: string; text?: string; service?: string }[] = [];
  for (const part of modules) {
    if (
      !part.name ||
      part.name === "metadata" ||
      body.has(part.name) ||
      /["\r\n\\]/.test(part.name)
    )
      throw new AppError("The build produced an invalid Worker module name.", 400);
    body.append(
      part.name,
      new Blob([Uint8Array.from(part.bytes)], { type: part.contentType }),
      part.name,
    );
  }
  if (mainModule) {
    if (!body.has(mainModule)) throw new AppError("The Worker entry module is missing.", 400);
    if (assets) bindings.push({ type: "assets", name: "ASSETS" });
    if (next) {
      bindings.push({ type: "images", name: "IMAGES" });
      if (!vinext) bindings.push({ type: "service", name: "WORKER_SELF_REFERENCE", service: name });
    }
    for (const [name, text] of Object.entries(runtime)) {
      if (bindings.some((b) => b.name === name))
        throw new AppError(
          `The Worker already uses the binding ${name}. Rename the environment variable.`,
          400,
        );
      bindings.push({ type: "secret_text", name, text });
    }
  }
  const config = {
    ...(output.spa && { not_found_handling: "single-page-application" }),
    ...(vinext && {
      html_handling: "none",
      not_found_handling: "none",
      run_worker_first: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    }),
    _headers: output.headers,
    _redirects: output.redirects,
  };
  body.set(
    "metadata",
    JSON.stringify({
      tags,
      compatibility_date: compatibilityDate,
      compatibility_flags: compatibilityFlags,
      ...(assets && { assets: { jwt: assets, config } }),
      ...(mainModule && { main_module: mainModule, bindings }),
    }),
  );
  return body;
}

export function managedWorker(api: WorkerTransport, access: WorkerDomainAccess) {
  const { account, token, name, script } = api;
  const owned = (id: string, tags: string[], alias: WorkerAlias) =>
    alias.service === name(id) && production(alias) && tags.includes(domainTag(alias));

  async function active(id: string, domain: string) {
    const [subdomain, tags] = await Promise.all([api.subdomain(), api.inspect(id)]);
    if (!tags || domain !== name(id) + "." + subdomain + ".workers.dev")
      throw new AppError(
        "The Worker does not match this project's release.",
        409,
        "HOSTING_RELEASE_MISMATCH",
      );
    return tags;
  }

  async function finish(id: string, subdomain: string, revision: string) {
    try {
      await api.enable(id);
    } catch (error) {
      // A retry after a committed upload may lose the enabling response too.
      // Reconcile both the remote revision and its actual routing state.
      const [tags, enabled] = await Promise.all([api.inspect(id), api.enabled(id)]);
      if (!tags?.includes(revision) || !enabled) throw error;
    }
    return {
      url: "https://" + name(id) + "." + subdomain + ".workers.dev",
      resource: name(id),
      revision,
    };
  }

  // A process crash can leave the upload committed but the URL unrecorded.
  // inspect verifies ownership. Only finish the exact revision that was in
  // flight, without checking out another commit or replacing a newer Worker.
  async function recover(project: string, deploymentId: string) {
    const id = key(project);
    const [subdomain, tags] = await Promise.all([api.subdomain(), api.inspect(id)]);
    const revision = releaseTag(deploymentId);
    if (!tags?.includes(revision))
      throw new AppError(
        "Cloudflare could not confirm the interrupted release. Redeploy to try again.",
        409,
        "HOSTING_RELEASE_MISMATCH",
      );
    return finish(id, subdomain, revision);
  }

  async function publish(
    project: string,
    deploymentId: string,
    output: CloudflareBuildOutput,
    runtimeEnv: Record<string, string> = {},
    progress?: (message: string) => void,
    measured?: ManagedReleaseRequest["onPhaseMeasured"],
  ) {
    const id = key(project);
    const [subdomain, existing] = await Promise.all([api.subdomain(), api.inspect(id)]);
    const revision = releaseTag(deploymentId);
    if (!existing?.includes(revision)) {
      let assets: string | undefined;
      if (output.assets.length) {
        const started = performance.now();
        progress?.(`Syncing ${output.assets.length} assets to Cloudflare`);
        assets = await api.uploadAssets(id, output.assets);
        measured?.("artifactUpload", Math.round(performance.now() - started));
      }
      const started = performance.now();
      if (assets) {
        const current = await api.inspect(id);
        if (JSON.stringify(current?.sort()) !== JSON.stringify(existing?.sort()))
          throw new AppError(
            "The Worker changed during publication. Try again.",
            409,
            "HOSTING_RELEASE_MISMATCH",
          );
      }
      const tags = (existing ?? [api.ownerTag(id)]).filter((t) => !t.startsWith("openship-rev-"));
      const body = workerUpload(name(id), [...tags, revision], output, runtimeEnv, assets);
      progress?.("Publishing the Worker and its assets");
      try {
        await api.upload(id, body);
      } catch (error) {
        // Retrying the upload would create another version if only the response was lost.
        if (!(await api.inspect(id))?.includes(revision)) throw error;
      }
      measured?.("edgePublish", Math.round(performance.now() - started));
    }
    return finish(id, subdomain, revision);
  }

  async function routing(id: string, domain: string) {
    const tags = await active(id, domain);
    const routes = await api.listDomains(id);
    const ours = routes.filter((route) => owned(id, tags, route));
    const aliases = ours
      .filter((route) => route.enabled !== false)
      .map((route) => route.hostname)
      .sort();
    return {
      domain,
      aliases,
      pending: false,
      zones: Object.fromEntries(ours.map((route) => [route.hostname, route.zone_id])),
      revision: digest(JSON.stringify([tags.slice().sort(), aliases])),
      consoleUrl:
        "https://dash.cloudflare.com/" +
        account +
        "/workers/services/view/" +
        name(id) +
        "/production/settings/domains",
    };
  }

  // A route added independently in Cloudflare can use the same hostname. Track the
  // immutable domain ID in the Worker tags so removing a project preserves that route.
  async function editTags(id: string, tags: string[]) {
    await cloudflareFetch(token, script(id) + "/script-settings", {
      method: "PATCH",
      body: JSON.stringify({ tags }),
    });
  }
  async function attach(id: string, domain: string, hostname: string) {
    if (!isValidCustomHostname(hostname) || isWildcardHostname(hostname))
      throw conflict("Choose a single public hostname for this Worker.");
    await access.lock(hostname).run(async () => {
      const zoneId = await access.zoneId(hostname);
      const tags = await active(id, domain);
      const matches = await api.domainsForHost(hostname);
      if (matches.length === 1 && owned(id, tags, matches[0])) return;
      if (matches.length) throw conflict("This hostname is already assigned to a Worker.");
      await access.checkRecords(zoneId, hostname);
      const result = await api.attach(id, hostname, zoneId);
      if (
        !result?.id ||
        result.hostname !== hostname ||
        result.service !== name(id) ||
        result.zone_id !== zoneId ||
        !production(result)
      )
        throw conflict("Cloudflare could not confirm the Worker's custom domain.");
      const marker = domainTag(result);
      try {
        await editTags(id, [...tags, marker]);
      } catch (error) {
        // The tag PATCH may have succeeded despite a lost response. Otherwise
        // undo only our freshly created route, identified by its immutable ID.
        const [current, aliases] = await Promise.all([
          api.inspect(id),
          api.domainsForHost(hostname),
        ]);
        const alias = aliases.find((candidate) => candidate.id === result.id);
        if (
          current &&
          alias &&
          production(alias) &&
          alias.service === name(id) &&
          domainTag(alias) === marker
        ) {
          if (current.includes(marker)) return;
          await api.detach(result.id);
        }
        throw error;
      }
    });
  }
  async function domains(project: string, domain: string, change?: SiteDomainChange) {
    const id = key(project);
    const state = await routing(id, domain);
    if (!change) return state;
    if (state.revision !== change.revision)
      throw conflict("The Worker changed. Refresh and try again.");
    const apply = async () => {
      for (const hostname of new Set(change.hostnames)) {
        if (state.aliases.includes(hostname)) continue;
        change.validation?.signal.throwIfAborted();
        await attach(id, domain, hostname);
      }
      return routing(id, domain);
    };
    return change.withMutation ? change.withMutation(apply) : apply();
  }

  async function detach(project: string, domain: string, alias: string) {
    const id = key(project);
    await access.lock(alias).run(async () => {
      const tags = await active(id, domain);
      const matches = await api.domainsForHost(alias);
      if (!matches.length) return;
      if (matches.length !== 1 || !owned(id, tags, matches[0]))
        throw conflict("This project's Worker does not own that custom domain.");
      await api.detach(matches[0].id);
      await editTags(
        id,
        tags.filter((tag) => tag !== domainTag(matches[0])),
      );
    });
  }

  async function remove(project: string) {
    const id = key(project);
    const tags = await api.inspect(id);
    if (!tags) return;
    const aliases = await api.listDomains(id);
    if (aliases.some((route) => !owned(id, tags, route)))
      throw conflict(
        "Detach the independently configured custom domains in Cloudflare before retrying removal.",
      );
    for (const alias of aliases) {
      await access.lock(alias.hostname).run(async () => {
        const current = await api.domainsForHost(alias.hostname);
        if (!current.length) return;
        if (current.length !== 1 || !owned(id, tags, current[0]) || current[0].id !== alias.id)
          throw conflict("The Worker domain changed during cleanup.");
        await api.detach(alias.id);
      });
    }
    if ((await api.listDomains(id)).length)
      throw conflict("Cloudflare is still detaching custom domains.");
    if (await api.inspect(id)) await cloudflareFetch(token, script(id), { method: "DELETE" });
  }

  return {
    publish,
    recover,
    domains,
    detach,
    remove,
    delivery: workerDelivery(api, key, active, routing),
    async traffic(project: string, domain: string, from: number, to: number) {
      const id = key(project);
      await active(id, domain);
      return workerInvocations(token, account, name(id), from, to);
    },
  };
}

/** The builder receives only build inputs. The caller retains the publication
 * fence and can replay a lost receipt without starting a second build. */
export function cloudflareManagedReleases(
  worker: Pick<ReturnType<typeof managedWorker>, "recover" | "publish">,
  build: typeof buildCloudflare,
) {
  return async (request: ManagedReleaseRequest) => {
    if (request.buildCompleted) {
      request.progress("Checking the published Worker revision");
      await request.publish(() => worker.recover(request.projectId, request.deploymentId));
      return;
    }
    const start = new Date().toISOString();
    const started = performance.now();
    await request.onBuildTiming?.("", start, null);
    // Explicit allow-list. Build scripts never receive runtime secrets or provider access.
    const { projectId, deploymentId, checkout, buildEnv, signal, progress, instructions, port, onPhaseMeasured } = request;
    const output = await build({
      projectId, deploymentId, checkout, buildEnv, signal, progress, instructions, port, onPhaseMeasured,
    });
    await request.onBuildTiming?.("", start, Math.round(performance.now() - started));
    signal.throwIfAborted();
    await request.publish(async () => {
      signal.throwIfAborted();
      return worker.publish(projectId, deploymentId, output, request.runtimeEnv, progress, onPhaseMeasured);
    });
  };
}
