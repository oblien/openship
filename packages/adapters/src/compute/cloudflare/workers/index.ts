import { workerScriptName } from "@repo/core/cloudflare-worker";
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { WORKER_BUNDLE_LIMITS, AppError } from "@repo/core";
import type { WorkerBundle } from "@repo/contracts";
import { machineName } from "../../machine";
import type { CloudflareBuildOutput } from "../build";
import type { ProvisionLock } from "../../../types";
import { CloudflareApiError, cloudflareFetch, cloudflareList } from "../../../cloudflare-api";
import type { ReadWorkerConsumers } from "./publication";
import { checkScriptName, type WorkerLink } from "./link";
import { managedWorker } from "./release";

type WorkerAsset = CloudflareBuildOutput["assets"][number];

export interface WorkerDomainAccess {
  assertWritable?(project: string, name: string): Promise<void>;
  lock(hostname: string): ProvisionLock;
  zoneId(hostname: string): Promise<string>;
  checkRecords(zoneId: string, hostname: string): Promise<void>;
}

// Uploading an entire multipart bucket can outlast the ordinary control request timeout.
const WORKER_UPLOAD_TIMEOUT_MS = 120_000;

export interface WorkerDomain {
  hostname: string;
  zoneId: string;
  enabled: boolean;
}
export interface WorkerAlias {
  id: string;
  service: string;
  hostname: string;
  zone_id: string;
  environment?: string;
  enabled?: boolean;
  previews_enabled?: boolean;
}
const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function validateWorkerDomain(domain: WorkerDomain) {
  if (!hostnamePattern.test(domain.hostname) || !/^[a-f0-9]{32}$/.test(domain.zoneId))
    throw new AppError("Enter a valid hostname and Cloudflare zone ID.", 400);
}
export function validateWorkerBundle(bundle: WorkerBundle) {
  if (!bundle.module?.trim() && !bundle.assets.length)
    throw new AppError("Select a Worker module or static assets.", 400);
  let bytes = Buffer.byteLength(bundle.module ?? "");
  const paths = new Set<string>();
  for (const asset of bundle.assets) {
    if (
      !asset.path.startsWith("/") ||
      asset.path
        .split("/")
        .slice(1)
        .some((s) => !s || s === "." || s === "..") ||
      /[?#%\\\u0000-\u001f]/.test(asset.path) ||
      paths.has(asset.path)
    )
      throw new AppError("Each asset needs a unique absolute path.", 400);
    paths.add(asset.path);
    if (
      !/^[\w.+-]+\/[\w.+-]+$/.test(asset.contentType) ||
      Buffer.from(asset.base64, "base64").toString("base64") !== asset.base64
    )
      throw new AppError("Invalid asset encoding or content type.", 400);
    bytes += Buffer.byteLength(asset.base64, "base64");
    if (bytes > WORKER_BUNDLE_LIMITS.bytes)
      throw new AppError("The Worker bundle exceeds the 3 MB upload limit.", 413);
  }
  if (bytes > WORKER_BUNDLE_LIMITS.bytes)
    throw new AppError("The Worker bundle exceeds the 3 MB upload limit.", 413);
}

function workerTransport(account: string, token: string, linked?: WorkerLink) {
  if (linked) checkScriptName(linked.name);
  if (!/^[a-f0-9]{32}$/.test(account) || !token)
    throw new AppError("Enter a Workers account ID and API token.", 400);
  const base = "/accounts/" + account + "/workers";
  const ownerTag = (id: string) => "openship-" + id;
  // Keep project Workers separate from individually provisioned compute destinations.
  const name = (id: string) =>
    /^site-[a-f0-9]{32}$/.test(id) ? workerScriptName(id, linked?.name) : machineName(id);
  const script = (id: string) => base + "/scripts/" + name(id);
  const subdomain = async () => {
    const result = await cloudflareFetch<{ subdomain: string }>(token, base + "/subdomain");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(result?.subdomain ?? ""))
      throw new AppError(
        "Choose a workers.dev subdomain for this Cloudflare account.",
        409,
        "COMPUTE_WORKER_SUBDOMAIN",
      );
    return result.subdomain;
  };
  async function inspect(id: string) {
    try {
      const result = await cloudflareFetch<{ tags?: string[] }>(token, script(id) + "/settings");
      if (!result?.tags?.includes(ownerTag(id)))
        throw new AppError("This Worker belongs to another destination.", 409, "COMPUTE_OWNERSHIP");
      return result.tags;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.providerStatus === 404) return null;
      throw error;
    }
  }
  async function uploadAssets(id: string, assets: WorkerAsset[]) {
    const files = new Map<string, WorkerAsset>();
    const manifest = Object.fromEntries(
      assets.map((asset) => {
        const hash = createHash("sha256")
          .update(asset.bytes)
          .update(extname(asset.path))
          .update(asset.contentType)
          .digest("hex")
          .slice(0, 32);
        files.set(hash, asset);
        return [asset.path, { hash, size: asset.bytes.byteLength }];
      }),
    );
    const session = await cloudflareFetch<{ jwt: string; buckets: string[][] }>(
      token,
      script(id) + "/assets-upload-session",
      { method: "POST", body: JSON.stringify({ manifest }) },
    );
    if (!session.jwt || !Array.isArray(session.buckets))
      throw new Error("Invalid Cloudflare upload session.");
    let complete: string | undefined = session.buckets.length ? undefined : session.jwt;
    for (const bucket of session.buckets) {
      const form = new FormData();
      for (const hash of bucket) {
        const file = files.get(hash);
        if (!file) throw new Error("Cloudflare requested an unknown asset.");
        const base64 = Buffer.from(
          file.bytes.buffer,
          file.bytes.byteOffset,
          file.bytes.byteLength,
        ).toString("base64");
        form.append(hash, new Blob([base64], { type: file.contentType }), hash);
      }
      const result = await cloudflareFetch<{ jwt?: string } | null>(
        session.jwt,
        base + "/assets/upload?base64=true",
        { method: "POST", body: form, timeoutMs: WORKER_UPLOAD_TIMEOUT_MS },
      );
      complete = result?.jwt ?? complete;
    }
    if (!complete) throw new Error("Cloudflare did not confirm the asset upload.");
    return complete;
  }
  const listDomains = async (id: string) =>
    (await cloudflareList<WorkerAlias>(token, base + "/domains?service=" + name(id))).filter(
      (domain) => domain.service === name(id),
    );
  const domainsForHost = async (hostname: string) =>
    (
      await cloudflareList<WorkerAlias>(
        token,
        base + "/domains?hostname=" + encodeURIComponent(hostname),
      )
    ).filter((domain) => domain.hostname === hostname);
  const attach = (id: string, hostname: string, zoneId: string) =>
    cloudflareFetch<WorkerAlias>(token, base + "/domains", {
      method: "PUT",
      body: JSON.stringify({
        hostname,
        service: name(id),
        zone_id: zoneId,
        environment: "production",
        enabled: true,
        previews_enabled: false,
      }),
    });
  const detach = (domainId: string) =>
    cloudflareFetch(token, base + "/domains/" + encodeURIComponent(domainId), { method: "DELETE" });
  const enable = (id: string) =>
    cloudflareFetch(token, script(id) + "/subdomain", {
      method: "POST",
      body: JSON.stringify({ enabled: true, previews_enabled: false }),
    });
  const routingStatus = async (id: string) => {
    const state = await cloudflareFetch<{ enabled: boolean; previews_enabled: boolean }>(
      token,
      script(id) + "/subdomain",
    );
    return {
      serving: state?.enabled === true,
      previewsDisabled: state?.previews_enabled === false,
    };
  };
  const upload = (id: string, body: FormData) =>
    cloudflareFetch(token, script(id), {
      method: "PUT",
      body,
      timeoutMs: WORKER_UPLOAD_TIMEOUT_MS,
    });
  return {
    account,
    token,
    name,
    ownerTag,
    script,
    inspect,
    uploadAssets,
    subdomain,
    listDomains,
    domainsForHost,
    attach,
    detach,
    enable,
    routingStatus,
    upload,
  };
}
export type WorkerTransport = ReturnType<typeof workerTransport>;

export function cloudflareWorkers(
  account: string,
  token: string,
  domains: WorkerDomainAccess,
  readConsumers?: ReadWorkerConsumers,
  linked?: WorkerLink,
) {
  const transport = workerTransport(account, token, linked);
  const {
    ownerTag,
    script,
    inspect,
    uploadAssets,
    subdomain,
    listDomains,
    domainsForHost,
    attach,
    detach,
    enable,
  } = transport;
  const accountApi = {
    kind: "worker" as const,
    account,
    managed: managedWorker(transport, domains, readConsumers, linked),
    async verify() {
      await subdomain();
    },
    async ensure(id: string) {
      await subdomain();
      const existing = await inspect(id);
      if (existing)
        throw new AppError(
          "A Worker already exists for this destination.",
          409,
          "COMPUTE_OWNERSHIP",
        );
      return machineName(id);
    },
    async publish(id: string, bundle: WorkerBundle, revision: number) {
      validateWorkerBundle(bundle);
      const tags = await inspect(id);
      const release = "openship-rev-" + revision;
      if (!tags?.includes(release)) {
        const metadata: Record<string, unknown> = {
          compatibility_date: "2025-09-01",
          tags: [ownerTag(id), release],
        };
        const body = new FormData();
        if (bundle.assets.length) {
          metadata.assets = {
            jwt: await uploadAssets(
              id,
              bundle.assets.map((asset) => ({
                path: asset.path,
                contentType: asset.contentType,
                bytes: Buffer.from(asset.base64, "base64"),
              })),
            ),
          };
          if (bundle.module) metadata.bindings = [{ name: "ASSETS", type: "assets" }];
        }
        if (bundle.module) {
          metadata.main_module = "worker.mjs";
          body.append(
            "worker.mjs",
            new Blob([bundle.module], { type: "application/javascript+module" }),
            "worker.mjs",
          );
        }
        body.append(
          "metadata",
          new Blob([JSON.stringify(metadata)], { type: "application/json" }),
          "metadata.json",
        );
        await cloudflareFetch(token, script(id), { method: "PUT", body });
      }
      await enable(id);
      return "https://" + machineName(id) + "." + (await subdomain()) + ".workers.dev";
    },
    async route(id: string, domain: WorkerDomain) {
      validateWorkerDomain(domain);
      if (!(await inspect(id)))
        throw new AppError(
          "Publish this Worker before connecting a domain.",
          409,
          "COMPUTE_WORKER_UNPUBLISHED",
        );
      const matches = await domainsForHost(domain.hostname);
      if (
        matches.some(
          (item) =>
            item.service !== machineName(id) ||
            item.zone_id !== domain.zoneId ||
            item.environment !== "production",
        )
      )
        throw new AppError(
          "The hostname is assigned to another Worker.",
          409,
          "COMPUTE_DOMAIN_OWNED",
        );
      if (domain.enabled && !matches.length) await attach(id, domain.hostname, domain.zoneId);
      if (!domain.enabled && matches.length) await detach(matches[0].id);
      return (await listDomains(id))
        .filter((item) => item.service === machineName(id))
        .map((item) => item.hostname);
    },
    async remove(id: string) {
      if (!(await inspect(id))) return;
      if ((await listDomains(id)).some((domain) => domain.service === machineName(id)))
        throw new AppError(
          "Detach the Worker’s custom domains in Cloudflare before retrying removal.",
          409,
          "COMPUTE_DOMAIN_ATTACHED",
        );
      await cloudflareFetch(token, script(id), { method: "DELETE" });
    },
  };
  return accountApi;
}
