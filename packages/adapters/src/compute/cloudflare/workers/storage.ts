import {
  AppError,
  validateWorkerStorage,
  validWorkerStorageTarget,
  type WorkerStorageBinding,
  type WorkerStorageKind,
} from "@repo/core";
import type { WorkerStorageOption, WorkerStorageRequest } from "@repo/contracts";
import { cloudflareFetch, cloudflareList, cloudflareRequest } from "../../../cloudflare-api";

const endpoints = {
  D1: "d1/database",
  KV: "storage/kv/namespaces",
  R2: "r2/buckets",
  Queue: "queues",
};
type Kind = WorkerStorageKind | "Queue";
const invalidResponse = () =>
  new AppError("Cloudflare returned invalid Worker storage details.", 502);

function option(kind: Kind, row: Record<string, unknown>): WorkerStorageOption {
  if (kind === "Queue") {
    const { queue_id: id, queue_name: name } = row;
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || typeof name !== "string" || !name)
      throw invalidResponse();
    return { id, name };
  }
  const name = kind === "KV" ? row?.title : row?.name;
  const id = kind === "R2" ? name : kind === "D1" ? row?.uuid : row?.id;
  if (
    typeof id !== "string" ||
    !validWorkerStorageTarget(kind, id) ||
    typeof name !== "string" ||
    !name
  )
    throw invalidResponse();
  if (kind === "R2") {
    const createdAt = row.creation_date;
    if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)))
      throw new AppError(
        "Cloudflare did not return the R2 creation date. Refresh the bucket list.",
        502,
      );
    return { id, name, createdAt };
  }
  return { id, name };
}

export function workerStorage(account: string, token: string) {
  const path = (kind: Kind) => "/accounts/" + account + "/" + endpoints[kind];

  async function list(kind: Kind): Promise<WorkerStorageOption[]> {
    if (kind !== "R2") {
      const rows = await cloudflareList<Record<string, unknown>>(token, path(kind));
      return rows.map((row) => option(kind, row));
    }
    // R2 uses cursor pagination, unlike KV and D1. Only default-jurisdiction
    // buckets are supported. Never offer OpenShip's managed backup storage.
    const options: WorkerStorageOption[] = [];
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const query = new URLSearchParams({ per_page: "100" });
      if (cursor) query.set("cursor", cursor);
      const body = await cloudflareRequest<{ buckets: { name: string; creation_date: string }[] }>(
        token,
        path(kind) + "?" + query,
      );
      if (!Array.isArray(body.result?.buckets)) throw invalidResponse();
      for (const bucket of body.result.buckets) {
        if (typeof bucket?.name !== "string") throw invalidResponse();
        if (!bucket.name.startsWith("openship-backup-")) options.push(option(kind, bucket));
      }
      const next = body.result_info?.cursor;
      if (!next) return options;
      if (typeof next !== "string" || cursor === next) throw invalidResponse();
      cursor = next;
    }
    throw new AppError("Too many R2 buckets to list.", 502);
  }

  async function manage(input: WorkerStorageRequest) {
    const { kind } = input;
    if (input.action === "list") return list(kind);
    const name = input.name;
    if (kind === "R2" && !validWorkerStorageTarget(kind, name))
      throw new AppError(
        "Choose an available R2 name with 3–63 lowercase letters, digits or interior hyphens.",
        400,
      );
    // Creation is explicit and never retried. If the last POST lost its response
    // the administrator can select the existing resource after refreshing.
    if ((await list(kind)).some((row) => row.name === name))
      throw new AppError("This resource already exists. Refresh the list and select it.", 409);
    const row = await cloudflareFetch<Record<string, unknown>>(token, path(kind), {
      method: "POST",
      body: JSON.stringify(
        kind === "KV" ? { title: name } : kind === "Queue" ? { queue_name: name } : { name },
      ),
    });
    const result = option(kind, row);
    if (result.name !== name) throw invalidResponse();
    return [result];
  }

  async function verify(rows: WorkerStorageBinding[]) {
    validateWorkerStorage(rows);
    for (const kind of new Set(rows.map((row) => row.kind))) {
      const available = new Map((await list(kind)).map((row) => [row.id, row]));
      for (const row of rows) {
        if (row.kind !== kind) continue;
        const resource = available.get(row.target);
        if (!resource)
          throw new AppError(
            "Selected " + kind + " storage is unavailable in this Cloudflare account.",
            409,
            "WORKER_STORAGE_CONFLICT",
          );
        if (kind === "R2" && resource.createdAt !== row.createdAt)
          throw new AppError(
            "The selected R2 bucket was replaced. Review its binding before deploying.",
            409,
            "WORKER_STORAGE_CONFLICT",
          );
      }
    }
  }
  return { manage, verify };
}
