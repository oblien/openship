import { AppError } from "@repo/core";
import type { ConnectionAuthorizationInput } from "@repo/contracts";
import { cloudflareFetch, cloudflareList } from "../../../lib/cloudflare-api";

type WorkerAccess = NonNullable<ConnectionAuthorizationInput["workerAccess"]>;

// Match the scope IDs in Cloudflare's /oauth/scopes catalog. Workers metadata
// covers script listings, domains, Workflows and Durable Object namespaces.
export function workerScopes(access: WorkerAccess) {
  const deploy = access === "deploy";
  const storage = deploy ? "write" : "read";
  return [
    "account-settings.read",
    deploy ? "workers-scripts.edit" : "workers-scripts.metadata_read",
    "zone.read",
    "query-cache.read",
    "vectorize.read",
    ...["d1", "workers-kv-storage", "workers-r2", "queues"].map((key) => key + "." + storage),
    ...(deploy ? ["workers-routes.read", "dns.read"] : []),
    "offline_access",
  ];
}

export function workerAccessGranted(access: WorkerAccess, granted?: string[]) {
  return (
    granted?.includes("account-settings.read") &&
    granted.includes(access === "deploy" ? "workers-scripts.edit" : "workers-scripts.metadata_read")
  );
}

export async function authorizedAccounts(token: string) {
  const rows = await cloudflareList<{ id: string; name: string }>(token, "/accounts", 50);
  if (!rows.length) throw new AppError("Choose a Cloudflare account to connect.", 403);
  return rows.map((row) => {
    if (
      typeof row?.id !== "string" ||
      !/^[a-f0-9]{32}$/.test(row.id) ||
      typeof row.name !== "string" ||
      !row.name.trim() ||
      row.name.length > 512
    )
      throw new AppError("Cloudflare returned an invalid account.", 502);
    return { id: row.id, name: row.name };
  });
}

export async function verifyWorkerInventory(token: string, accountId: string) {
  if (!/^[a-f0-9]{32}$/.test(accountId)) throw new AppError("Choose a Cloudflare account.", 409);
  const scripts = await cloudflareFetch<unknown>(
    token,
    "/accounts/" + accountId + "/workers/scripts?per_page=1",
  );
  if (!Array.isArray(scripts))
    throw new AppError("Cloudflare returned an invalid Worker list.", 502);
}

export async function bindWorkerAccount(token: string, access: WorkerAccess, selectedId?: string) {
  const accounts = await authorizedAccounts(token);
  const fields = { workerAccess: access, manageDns: "off", manageWorkers: "off" };
  // One refresh token must have a single owner. Never default to the first
  // account or duplicate the grant across independently rotating credentials.
  if (!selectedId && accounts.length > 1) return fields;
  const account = selectedId ? accounts.find((item) => item.id === selectedId) : accounts[0];
  if (!account) throw new AppError("Choose an account authorized by Cloudflare.", 403);
  await verifyWorkerInventory(token, account.id);
  return {
    ...fields,
    accountId: account.id,
    accountName: account.name,
    manageWorkers: access === "deploy" ? "on" : "off",
  };
}
