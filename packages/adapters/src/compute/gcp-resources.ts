import { createHash } from "node:crypto";
import { AppError, type ComputeSpec } from "@repo/core";
import { checkGoogleOperation, type GoogleOperation, type GoogleProject } from "./gcp-account";
import { machineName } from "./machine";

type Resource = { name: string; description?: string; id: string };
export function ownershipError(): never {
  throw new AppError(
    "The Google Cloud resource no longer matches this destination. Inspect it before continuing.",
    409,
    "COMPUTE_OWNERSHIP",
  );
}

/** Reconstruct in-flight work from Compute Engine even when the last HTTP response was lost. */
export async function googleOperations(api: GoogleProject, id: string) {
  const query = new URLSearchParams({
    filter: `targetLink eq ".*/${machineName(id)}(-[a-z0-9-]+)?"`,
    maxResults: "500",
  });
  const seen = new Set<string>();
  const results: GoogleOperation[] = [];
  do {
    const page = await api.request<{
      items?: Record<string, { operations?: GoogleOperation[] }>;
      nextPageToken?: string;
      unreachables?: string[];
    }>("aggregated/operations", "GET", undefined, query);
    if (!page || page.unreachables?.length)
      throw new AppError("Google Cloud operation status is unavailable.", 503, "COMPUTE_GCP_BUSY");
    for (const scope of Object.values(page.items ?? {})) results.push(...(scope.operations ?? []));
    if (!page.nextPageToken) break;
    if (seen.has(page.nextPageToken) || seen.size >= 32)
      throw new AppError("Invalid Google operation continuation.", 503, "COMPUTE_GCP_BUSY");
    seen.add(page.nextPageToken);
    query.set("pageToken", page.nextPageToken);
  } while (true);
  return results;
}

export function googleResources(
  api: GoogleProject,
  id: string,
  revision: number,
  operations: GoogleOperation[],
) {
  const name = machineName(id);
  const description = "openship-destination/" + id;
  const ref = (path: string) => `projects/${api.project}/${path}`;
  async function owned<T extends Resource>(path: string) {
    const item = await api.request<T>(path);
    if (item && (item.description !== description || item.name !== path.split("/").at(-1)))
      ownershipError();
    return item;
  }
  async function mutate(path: string, method: string, body?: object) {
    const bytes = createHash("sha256")
      .update(JSON.stringify([id, revision, path, method, body]))
      .digest();
    bytes[6] = (bytes[6] & 15) | 80;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = bytes.toString("hex", 0, 16);
    const requestId = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
    const prior = operations.find((op) => op.clientOperationId === requestId);
    checkGoogleOperation(prior);
    if (!prior) await api.write(path, method, body, requestId);
  }
  async function ensure<T extends Resource>(
    collection: string,
    resourceName: string,
    properties: object,
  ) {
    const existing = await owned<T>(collection + "/" + resourceName);
    if (!existing)
      await mutate(collection, "POST", { name: resourceName, description, ...properties });
    return existing;
  }
  return { name, description, ref, owned, ensure, mutate };
}
type Resources = ReturnType<typeof googleResources>;
type Firewall = Resource & {
  sourceRanges?: string[];
  allowed?: { IPProtocol: string; ports?: string[] }[];
  network: string;
  disabled?: boolean;
  direction?: string;
  targetTags?: string[];
};

export async function googleFirewalls(
  api: GoogleProject,
  resources: Resources,
  spec?: ComputeSpec,
) {
  const { name, description, ref, mutate } = resources;
  const network = ref("global/networks/" + name);
  const rules = spec
    ? [
        { suffix: "ssh", source: spec.managementIp + "/32", protocol: "tcp", ports: ["22"] },
        { suffix: "web", source: "0.0.0.0/0", protocol: "tcp", ports: ["80", "443"] },
        ...(spec.ports ?? []).map((p, i) => ({
          suffix: "port-" + i,
          source: p.source,
          protocol: p.protocol,
          ports: [String(p.port)],
        })),
      ]
    : [];
  const query = new URLSearchParams({
    filter: `description = "${description}"`,
    maxResults: "500",
  });
  const page = await api.request<{ items?: Firewall[]; nextPageToken?: string }>(
    "global/firewalls",
    "GET",
    undefined,
    query,
  );
  if (!page || page.nextPageToken) ownershipError();
  const existing = new Map((page.items ?? []).map((f) => [f.name, f]));
  for (const firewall of existing.values()) {
    if (
      firewall.description !== description ||
      !firewall.network.endsWith("/" + network) ||
      !new RegExp("^" + name + "-(?:ssh|web|port-[0-9]+)$").test(firewall.name)
    )
      ownershipError();
  }
  for (const rule of rules) {
    const ruleName = name + "-" + rule.suffix;
    const old = existing.get(ruleName);
    existing.delete(ruleName);
    const allowed = [{ IPProtocol: rule.protocol, ports: rule.ports }];
    const fields = { sourceRanges: [rule.source], allowed, targetTags: [name], disabled: false };
    if (!old) {
      await mutate("global/firewalls", "POST", {
        name: ruleName,
        description,
        network,
        direction: "INGRESS",
        ...fields,
      });
      return false;
    }
    if (old.direction !== "INGRESS") ownershipError();
    if (
      old.disabled ||
      old.targetTags?.join() !== name ||
      old.sourceRanges?.join() !== rule.source ||
      old.allowed?.length !== 1 ||
      old.allowed[0].IPProtocol !== rule.protocol ||
      [...(old.allowed[0].ports ?? [])].sort().join() !== [...rule.ports].sort().join()
    ) {
      await mutate("global/firewalls/" + ruleName, "PATCH", fields);
      return false;
    }
  }
  for (const ruleName of existing.keys()) {
    await mutate("global/firewalls/" + ruleName, "DELETE");
    return false;
  }
  return true;
}
