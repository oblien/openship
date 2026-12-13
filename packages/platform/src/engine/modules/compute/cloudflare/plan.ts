import { manifestSection as object, workerManifest } from "../../../lib/worker-manifest";
import { validWorkerSchedules } from "./approval";
import {
  WORKER_ASSET_KEYS,
  WORKER_BUILD_KEYS,
  WORKER_CONFIG_FILES,
  WORKER_ENV_BINDINGS,
  WORKER_STORAGE,
  WORKER_EVENT_KEYS,
  validWorkerEvents,
  declaredWorkerClasses,
  WORKER_VARIABLE_NAME,
} from "@repo/core";
import { WorkerEventsSchema, type WorkerPlan, type WorkerResource } from "@repo/contracts";
import { Value } from "@sinclair/typebox/value";

type Section = Record<string, unknown>;
type Plan = WorkerPlan["environments"][number];
const supported = new Set<string>(WORKER_BUILD_KEYS);
const assetKeys = new Set<string>(WORKER_ASSET_KEYS);
const scoped = new Set<string>(WORKER_ENV_BINDINGS);
const text = (value: unknown) =>
  typeof value === "string" && value.length <= 256 && value.trim() && !/[\x00-\x1f]/.test(value)
    ? value.trim()
    : undefined;

function review(base: Section, environment: string, selected: Section): Plan {
  const resources: WorkerResource[] = [];
  const declared: NonNullable<Plan["bindings"]> = [];
  const invalid = new Set<string>();
  const conflicts = new Set<string>();
  const unsupported = new Set<string>();
  const bindings = new Set<string>();
  function bind(name: string) {
    if (bindings.has(name)) conflicts.add(name);
    bindings.add(name);
  }

  for (const key of new Set([...Object.keys(base), ...Object.keys(selected)])) {
    if (
      !supported.has(key) &&
      !scoped.has(key) &&
      !WORKER_EVENT_KEYS.some((field) => field === key)
    )
      unsupported.add(key);
  }
  if (!text(selected.main ?? base.main)) invalid.add("main");
  if (!text(selected.compatibility_date ?? base.compatibility_date))
    invalid.add("compatibility_date");
  if (object(selected.vars)) {
    for (const name of Object.keys(selected.vars)) {
      if (WORKER_VARIABLE_NAME.test(name)) {
        bind(name);
        declared.push({
          name,
          type: typeof selected.vars[name] === "string" ? "plain_text" : "json",
        });
      } else invalid.add("vars");
    }
  } else if (selected.vars !== undefined) invalid.add("vars");
  const assets = selected.assets ?? base.assets;
  if (assets !== undefined) {
    if (!object(assets) || !text(assets.directory)) invalid.add("assets.directory");
    if (object(assets)) {
      for (const key of Object.keys(assets))
        if (!assetKeys.has(key)) unsupported.add("assets." + key);
      const binding = text(assets.binding);
      if (binding && binding === assets.binding && WORKER_VARIABLE_NAME.test(binding)) {
        bind(binding);
        declared.push({ name: binding, type: "assets" });
      } else if (assets.binding !== undefined) invalid.add("assets.binding");
    }
  }

  function read(
    key: string,
    rows: unknown,
    kind: WorkerResource["kind"],
    bindingKey: string | undefined,
    nameKey?: string,
    idKey?: string,
    local?: readonly string[],
  ) {
    if (rows === undefined) return;
    if (!Array.isArray(rows) || !rows.length) {
      invalid.add(key);
      return;
    }
    for (const row of rows) {
      if (!object(row)) {
        invalid.add(key);
        continue;
      }
      if (local) {
        for (const field of Object.keys(row)) {
          if (![bindingKey, nameKey, idKey, ...local].includes(field))
            unsupported.add(key + "." + field);
        }
      }
      const binding = bindingKey && text(row[bindingKey]);
      const name = nameKey && text(row[nameKey]);
      const id = idKey && text(row[idKey]);
      if (
        (bindingKey && (!binding || binding !== row[bindingKey])) ||
        (nameKey && row[nameKey] !== undefined && (!name || name !== row[nameKey])) ||
        (idKey && row[idKey] !== undefined && (!id || id !== row[idKey])) ||
        (!name && !["KV", "D1", "R2"].includes(kind))
      ) {
        invalid.add(key);
        continue;
      }
      if (binding) bind(binding);
      // D1 names can describe a proposed database. Only an ID references one.
      const action =
        kind === "Durable Object" || kind === "Consumer"
          ? "review"
          : id || (name && kind !== "D1")
            ? "reference"
            : "create";
      resources.push({ kind, action, binding, name, id });
    }
  }

  for (const [key, fields] of Object.entries(WORKER_STORAGE))
    read(key, selected[key], fields.kind, "binding", fields.name, fields.id, fields.local);
  if (resources.length > 100) invalid.add("bindings");
  if (selected.services !== undefined) unsupported.add("services");
  read("services", selected.services, "Service", "binding", "service");
  const queues = selected.queues;
  if (object(queues) && ("producers" in queues || "consumers" in queues)) {
    read("queues.producers", queues.producers, "Queue", "binding", "queue");
    read("queues.consumers", queues.consumers, "Consumer", undefined, "queue");
  } else if (queues !== undefined) invalid.add("queues");
  const durable = selected.durable_objects;
  if (object(durable) && "bindings" in durable)
    read("durable_objects.bindings", durable.bindings, "Durable Object", "name", "class_name");
  else if (durable !== undefined) invalid.add("durable_objects");
  const triggers = Object.hasOwn(selected, "triggers") ? selected.triggers : base.triggers;
  if (object(triggers) && Array.isArray(triggers.crons)) {
    for (const cron of triggers.crons) {
      const name = text(cron);
      if (name) resources.push({ kind: "Cron", action: "review", name });
      else invalid.add("triggers.crons");
    }
  } else if (triggers !== undefined) invalid.add("triggers");
  const config: Section = {};
  for (const key of WORKER_EVENT_KEYS) {
    const value = Object.hasOwn(selected, key) || scoped.has(key) ? selected[key] : base[key];
    if (value !== undefined) config[key] = value;
  }
  let events: Plan["events"];
  if (Object.keys(config).length) {
    if (Value.Check(WorkerEventsSchema, config) && validWorkerEvents(config)) {
      if (validWorkerSchedules(config)) {
        events = config;
        // A named environment may own inherited classes it does not bind.
        const bound = new Set(config.durable_objects?.bindings.map((row) => row.class_name));
        for (const name of declaredWorkerClasses(config)) {
          if (!bound.has(name)) resources.push({ kind: "Durable Object", action: "review", name });
        }
      } else invalid.add("triggers.crons");
    } else {
      // Report malformed or unsupported sections independently. When the
      // shape is valid, the error is a relationship between declarations.
      const keys = Object.keys(config);
      const malformed = keys.filter(
        (key) => !Value.Check(WorkerEventsSchema, { [key]: config[key] }),
      );
      for (const key of malformed.length ? malformed : keys) {
        if (![...invalid].some((field) => field === key || field.startsWith(key + ".")))
          unsupported.add(key);
      }
    }
  }
  return {
    environment,
    resources,
    ...(declared.length && { bindings: declared }),
    ...(events && { events }),
    unsupported: [...unsupported].sort(),
    invalid: [...invalid].sort(),
    conflicts: [...conflicts].sort(),
  };
}

/** Static analysis only. Never execute project code, read credentials, or return parser
 * messages (they can contain raw secrets). Wrangler remains authoritative at build time. */
export function workerPlan(
  files: readonly { name: string; type?: string }[],
  contents: Record<string, string>,
): WorkerPlan | undefined {
  const matches = WORKER_CONFIG_FILES.filter((file) =>
    files.some((f) => f.type !== "dir" && f.name === file),
  );
  const file = matches[0];
  if (files.some((f) => f.name === "cloudflare.config.ts" && f.type !== "dir"))
    return { file: "cloudflare.config.ts", environments: [] };
  if (!file) return;
  if (matches.length > 1) return { file: matches.join(", "), error: "ambiguous", environments: [] };
  const invalid: WorkerPlan = { file, error: "invalid", environments: [] };
  const source = contents[file];
  const base = workerManifest(contents, file);
  if (!base || (base.env !== undefined && !object(base.env))) return invalid;
  try {
    // Bound work when expanding inherited settings across named environments.
    const entries = Object.entries(base.env ?? {});
    if (entries.length > 128 || source.length * (1 + entries.length) > 8 * 1024 * 1024)
      return invalid;
    const environments = [review(base, "", base)];
    for (const [name, section] of entries) {
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(name) || !object(section)) return invalid;
      environments.push(review(base, name, section));
    }
    return { file, environments };
  } catch {
    // diagnostics-ignore: Block an invalid plan without exposing repository values.
    return invalid;
  }
}

/** Convert only safe requirements, never config values, into the review model. */
export function reviewCliRequirements(
  input: Awaited<ReturnType<typeof import("@repo/adapters/compute").previewCloudflare>>,
  mode = "",
): WorkerPlan {
  const section = input.events ?? {};
  const plan = review({ main: "module", compatibility_date: "managed" }, mode, section as Section);
  if (input.storage.length > 100) plan.invalid.push("bindings");
  for (const { kind, binding, sourceName: name, sourceId: id } of input.storage) {
    plan.resources.push({
      kind,
      binding,
      name,
      id,
      action: id || (name && kind === "R2") ? "reference" : "create",
    });
  }
  if (input.bindings.length) plan.bindings = input.bindings;
  if (input.secrets.length) plan.requiredSecrets = input.secrets;
  return { file: "cloudflare.config.ts", environments: [plan] };
}
