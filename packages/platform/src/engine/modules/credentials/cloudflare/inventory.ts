import { AppError, cloudflareInventoryEnabled, pendingCloudflareAccount } from "@repo/core";
import type { CloudflareInventoryRequest } from "@repo/contracts";
import { cloudflareInventory } from "@repo/adapters/compute";
import { workerInventoryOwner } from "../../compute/cloudflare/ownership";
import { getConnectionAccess } from "../connection-authorization";
import { authorizedAccounts } from "./oauth";

// Discovery can use a read-only grant. Never return the compute adapter to that caller.
export async function readCloudflareInventory(
  org: string,
  id: string,
  { kind }: CloudflareInventoryRequest,
) {
  const { publicFields: fields, secrets } = await getConnectionAccess(
    org,
    id,
    (provider): provider is "cloudflare" => provider === "cloudflare",
  );
  if (kind === "Account" && pendingCloudflareAccount(fields))
    return { items: await authorizedAccounts(secrets.apiToken) };
  if (
    kind === "Account" ||
    !cloudflareInventoryEnabled(fields) ||
    !/^[a-f0-9]{32}$/.test(fields.accountId)
  )
    throw new AppError("Select an authorized Cloudflare Workers account.", 409);
  return listAccountResources(org, fields.accountId, secrets.apiToken, kind);
}

export async function listAccountResources(
  org: string,
  accountId: string,
  token: string,
  kind: Exclude<CloudflareInventoryRequest["kind"], "Account">,
) {
  const inventory = await cloudflareInventory(accountId, token, { kind });
  if (kind !== "Worker") return inventory;
  const lookup = await workerInventoryOwner(org, accountId);
  for (const item of inventory.items) {
    const owner = lookup(item);
    if (!owner) continue;
    item.managed = true;
    item.ownership = owner.ownership;
  }
  return inventory;
}
