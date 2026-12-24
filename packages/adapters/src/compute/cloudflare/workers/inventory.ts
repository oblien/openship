import type { CloudflareInventoryRequest, CloudflareInventory } from "@repo/contracts";
import { AppError } from "@repo/core";
import { cloudflareFetch, cloudflareList } from "../../../cloudflare-api";
import { listWorkerScripts } from "./scripts";
import { workerStorage } from "./storage";

type Row = Record<string, unknown>;

function field(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 1024)
    throw new AppError("Invalid Cloudflare resource identifier.", 502);
  return value;
}

// Return a positive list of display fields. In particular, never forward database
// origins, connection strings, script settings or credentials to the dashboard.
export async function cloudflareInventory(
  account: string,
  token: string,
  { kind }: { kind: Exclude<CloudflareInventoryRequest["kind"], "Account"> },
): Promise<CloudflareInventory> {
  const base = "/accounts/" + account + "/";
  const list = (path: string) => cloudflareList<Row>(token, base + path, 50);
  const all = async (path: string) => {
    const rows = await cloudflareFetch<Row[]>(token, base + path);
    if (!Array.isArray(rows)) throw new AppError("Invalid Cloudflare resource list.", 502);
    return rows;
  };
  switch (kind) {
    case "D1":
    case "KV":
    case "R2":
    case "Queue":
      return { items: await workerStorage(account, token).manage({ action: "list", kind }) };
    case "Worker":
      return {
        items: (await listWorkerScripts(token, "/accounts/" + account)).map(
          ({ id, name, managed }) => ({ id, name, managed }),
        ),
      };
    case "DurableObject":
      return {
        items: (await list("workers/durable_objects/namespaces")).map((row) => ({
          id: field(row.id),
          name: field(row.class ?? row.name ?? row.id),
          worker: row.script ? field(row.script) : undefined,
        })),
      };
    case "Hyperdrive":
      return {
        items: (await list("hyperdrive/configs")).map((row) => ({
          id: field(row.id),
          name: field(row.name),
        })),
      };
    case "Vectorize":
      return {
        items: (await all("vectorize/v2/indexes")).map((row) => ({
          id: field(row.name),
          name: field(row.name),
        })),
      };
    case "Workflow":
      return {
        items: (await list("workflows")).map((row) => ({
          id: field(row.id ?? row.name),
          name: field(row.name),
          worker: row.script_name ? field(row.script_name) : undefined,
        })),
      };
    case "Domain":
      return {
        items: (await list("workers/domains")).map((row) => ({
          id: field(row.id),
          name: field(row.hostname),
          worker: field(row.service),
        })),
      };
    case "Zone": {
      const rows = await cloudflareList<Row>(
        token,
        "/zones?account.id=" + encodeURIComponent(account),
        50,
      );
      return {
        items: rows
          .filter((row) => (row.account as Row)?.id === account)
          .map((row) => ({ id: field(row.id), name: field(row.name) })),
      };
    }
  }
}
