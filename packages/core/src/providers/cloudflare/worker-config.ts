import { AppError } from "../../errors";

/** Shared by the passive repository scan and the offline build container. */
export const WORKER_CONFIG_FILES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"] as const;
// os- names belong to generated sites and cannot be taken over by a Git link.
export const LINKABLE_WORKER_NAME = /^(?!os-)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const WORKER_VARIABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const WORKER_ASSET_KEYS = [
  "directory",
  "binding",
  "run_worker_first",
  "not_found_handling",
  "html_handling",
] as const;
export const WORKER_BUILD_KEYS = [
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "vars",
  "assets",
  "env",
  "dev",
  "account_id",
  "observability",
  "tsconfig",
  "define",
  "minify",
  "keep_names",
  "jsx_factory",
  "jsx_fragment",
  "alias",
] as const;

// Wrangler requires resource declarations to be repeated in named environments.
// Only skip explicitly known, non-inheritable fields from the base configuration.
export const WORKER_ENV_BINDINGS = [
  "kv_namespaces",
  "d1_databases",
  "r2_buckets",
  "durable_objects",
  "queues",
  "services",
] as const;

export const WORKER_STORAGE = {
  d1_databases: {
    kind: "D1",
    id: "database_id",
    name: "database_name",
    local: ["preview_database_id", "migrations_dir", "migrations_table"],
  },
  kv_namespaces: { kind: "KV", id: "id", name: undefined, local: ["preview_id"] },
  r2_buckets: { kind: "R2", id: undefined, name: "bucket_name", local: ["preview_bucket_name"] },
} as const;

export type WorkerStorageKind = (typeof WORKER_STORAGE)[keyof typeof WORKER_STORAGE]["kind"];

export interface WorkerStorageBinding {
  kind: WorkerStorageKind;
  binding: string;
  /** Approved Cloudflare database UUID, namespace ID or bucket name. */
  target: string;
  /** R2 bucket names can be reused. Pin the creation timestamp too. */
  createdAt?: string;
  /** Original declaration, independent of the account resource chosen in OpenShip. */
  sourceId?: string;
  sourceName?: string;
}

export function validWorkerStorageTarget(kind: WorkerStorageKind, target: string) {
  if (kind === "D1") return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(target);
  if (kind === "KV") return /^[a-f0-9]{32}$/i.test(target);
  return (
    kind === "R2" &&
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(target) &&
    !target.startsWith("openship-backup-")
  );
}

export function validateWorkerStorage(rows: WorkerStorageBinding[]) {
  const seen = new Set<string>();
  for (const row of rows) {
    if (
      !row.binding.trim() ||
      seen.has(row.binding) ||
      !validWorkerStorageTarget(row.kind, row.target)
    )
      throw new AppError("Select a valid storage resource for each unique Worker binding.", 400);
    if (row.kind === "R2" && (!row.createdAt || !Number.isFinite(Date.parse(row.createdAt))))
      throw new AppError("Select the R2 bucket again to confirm its creation date.", 409);
    seen.add(row.binding);
  }
}
