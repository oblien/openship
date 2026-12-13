import { WORKER_VARIABLE_NAME, type WorkerStorageKind, type WorkerEvents } from "@repo/core";

// Only constant controller diagnostics can be returned by the preview API.
export class WorkerOutputError extends Error {}

type Section = Record<string, unknown>;
type Source = { kind: WorkerStorageKind; binding: string; sourceName?: string; sourceId?: string };

function object(value: unknown, allowed?: string[]): Section {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new WorkerOutputError("Invalid Cloudflare Build Output object.");
  if (allowed) {
    const extra = Object.keys(value).find((key) => !allowed.includes(key));
    if (extra !== undefined)
      throw new WorkerOutputError("Unsupported Cloudflare Build Output setting.");
  }
  return value as Section;
}

function text(value: unknown) {
  if (
    typeof value !== "string" ||
    !value ||
    value.trim() !== value ||
    value.length > 256 ||
    /[\x00-\x1f]/.test(value)
  )
    throw new WorkerOutputError("Invalid Cloudflare Worker resource name.");
  return value;
}

function optional(value: unknown) {
  return value === undefined ? undefined : text(value);
}

// Build Output uses camelCase, while script metadata expects snake_case.
// Sending a misspelled redaction option can silently expose query strings.
function observability(
  raw: unknown,
  group: "root" | "issues" | "logs" | "traces" = "root",
): Section | undefined {
  if (raw === undefined) return;
  const common = ["enabled", "headSamplingRate"];
  const fields =
    group === "root"
      ? [...common, "redactQueryString", "issues", "logs", "traces"]
      : group === "issues"
        ? ["enabled"]
        : [...common, "persist", ...(group === "logs" ? ["invocationLogs"] : [])];
  const result: Section = {};
  for (const [key, value] of Object.entries(object(raw, fields))) {
    if (key === "logs" || key === "issues" || key === "traces") {
      result[key] = observability(value, key);
      continue;
    }
    if (
      key === "headSamplingRate"
        ? typeof value !== "number" || !(value >= 0 && value <= 1)
        : typeof value !== "boolean"
    )
      throw new WorkerOutputError("Invalid Cloudflare observability setting: " + key);
    result[key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase())] = value;
  }
  return result;
}

/** Read data only. Never import project code here. No account, script name or
 * resource identifier from Build Output is used as a publication target. */
export function readCliWorker(raw: unknown, mode = "") {
  const output = object(raw, ["root", "worker", "assets"]);
  const root = object(output.root, ["buildContext", "producer", "accountId"]);
  const context = object(root.buildContext ?? {});
  if (context.isPreview || (context.mode ?? "") !== mode)
    throw new WorkerOutputError("Rebuild the Worker for the selected Cloudflare mode.");
  const worker = object(output.worker, [
    "name",
    "compatibilityDate",
    "compatibilityFlags",
    "manifest",
    "env",
    "assets",
    "triggers",
    "exports",
    "observability",
  ]);
  const manifest = object(worker.manifest, ["type", "mainModule", "modules"]);
  const partial = manifest.type === "partial";
  if (!partial && manifest.type !== "complete")
    throw new WorkerOutputError("Unsupported Worker module manifest.");
  const modules = object(partial && manifest.modules === undefined ? {} : manifest.modules);
  const main = text(manifest.mainModule);
  const storage: Source[] = [];
  const events: WorkerEvents = {};
  const vars: Section = Object.create(null);
  const secrets: string[] = [];
  let assetBinding: string | undefined;
  for (const [binding, raw] of Object.entries(object(worker.env ?? {}))) {
    if (!WORKER_VARIABLE_NAME.test(binding) || binding.length > 256)
      throw new WorkerOutputError("Invalid Cloudflare binding name.");
    const row = object(raw);
    const check = (...keys: string[]) => object(row, ["type", ...keys]);
    switch (row.type) {
      case "text":
      case "json":
        check("value");
        if (!Object.hasOwn(row, "value") || (row.type === "text" && typeof row.value !== "string"))
          throw new WorkerOutputError("Invalid Cloudflare Worker variable.");
        vars[binding] = row.value;
        break;
      case "secret":
        check();
        secrets.push(binding);
        break;
      case "assets":
        check();
        if (assetBinding) throw new WorkerOutputError("Only one assets binding is supported.");
        assetBinding = binding;
        break;
      case "d1":
      case "kv":
      case "r2":
        check("name", "dev", ...(row.type === "r2" ? [] : ["id"]));
        storage.push({
          kind: row.type === "d1" ? "D1" : row.type === "kv" ? "KV" : "R2",
          binding,
          sourceName: optional(row.name),
          sourceId: optional(row.id),
        });
        break;
      case "queue":
        check("name", "dev");
        ((events.queues ??= {}).producers ??= []).push({
          binding,
          queue: text(row.name ?? binding),
        });
        break;
      case "durable-object":
        check("worker", "exportName");
        if (text(row.worker) !== text(worker.name))
          throw new WorkerOutputError("External Durable Objects are unsupported.");
        (events.durable_objects ??= { bindings: [] }).bindings.push({
          name: binding,
          class_name: text(row.exportName),
        });
        break;
      default:
        throw new WorkerOutputError(
          "Unsupported Cloudflare binding. Check the supported resource types.",
        );
    }
  }
  if (worker.exports !== undefined) {
    events.exports = Object.create(null);
    for (const [name, value] of Object.entries(object(worker.exports))) {
      const row = object(value, ["type", "storage"]);
      if (row.type !== "durable-object" || row.storage !== "sqlite")
        throw new WorkerOutputError("Only SQLite Durable Object exports are supported.");
      events.exports![name] = { type: "durable-object", storage: "sqlite" };
    }
    if (!Object.keys(events.exports!).length) delete events.exports;
  }
  if (worker.triggers !== undefined && !Array.isArray(worker.triggers))
    throw new WorkerOutputError("Invalid Cloudflare Worker triggers.");
  for (const value of worker.triggers ?? []) {
    const row = object(value);
    if (row.type === "scheduled") {
      object(row, ["type", "schedule"]);
      (events.triggers ??= { crons: [] }).crons.push(text(row.schedule));
    } else if (row.type === "queue") {
      object(row, [
        "type",
        "name",
        "maxBatchSize",
        "maxBatchTimeout",
        "maxConcurrency",
        "maxRetries",
        "retryDelay",
      ]);
      const settings: Record<string, number> = {};
      for (const [key, value] of Object.entries(row)) {
        if (key === "name" || key === "type") continue;
        if (!Number.isInteger(value))
          throw new WorkerOutputError("Invalid Cloudflare consumer setting.");
        settings[key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())] = Number(value);
      }
      ((events.queues ??= {}).consumers ??= []).push({ queue: text(row.name), ...settings });
    } else
      throw new WorkerOutputError("Unsupported Cloudflare trigger. Configure domains in OpenShip.");
  }
  const assets = object(worker.assets ?? {}, [
    "htmlHandling",
    "notFoundHandling",
    "runWorkerFirst",
  ]);
  if (!output.assets && (assetBinding || worker.assets))
    throw new WorkerOutputError("Worker assets are missing.");
  // Project only the names and the types the publisher will actually send.
  const bindings: { name: string; type: "plain_text" | "json" | "assets" }[] = Object.entries(
    vars,
  ).map(([name, value]) => ({ name, type: typeof value === "string" ? "plain_text" : "json" }));
  if (assetBinding) bindings.push({ name: assetBinding, type: "assets" });
  return {
    main,
    modules,
    partial,
    requirements: {
      storage,
      events: Object.keys(events).length ? events : undefined,
      secrets,
      bindings,
    },
    settings: {
      vars,
      compatibilityDate: worker.compatibilityDate,
      compatibilityFlags: worker.compatibilityFlags ?? [],
      observability: observability(worker.observability),
      assets: output.assets
        ? {
            binding: assetBinding,
            html_handling: assets.htmlHandling,
            not_found_handling: assets.notFoundHandling,
            run_worker_first: assets.runWorkerFirst,
          }
        : undefined,
    },
  };
}
