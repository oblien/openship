import { assertWorkerChange } from "../src/engine/modules/compute/cloudflare/change";
import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { WorkerPlanSchema } from "@repo/contracts";
import { assertWorkerEventApproval } from "../src/engine/modules/compute/cloudflare/approval";
import { workerPlan } from "../src/engine/modules/compute/cloudflare/plan";

const entry = { main: "index.ts", compatibility_date: "2026-07-01" };
function scan(source: string, name = "wrangler.jsonc") {
  const plan = workerPlan([{ name }], { [name]: source })!;
  expect(Value.Check(WorkerPlanSchema, plan)).toBe(true);
  return plan;
}

it.each(["STATIC_FILES", "STATIC-FILES", " STATIC_FILES "])(
  "validates the exact asset binding %s",
  (binding) => {
    const plan = scan(JSON.stringify({ ...entry, assets: { directory: "public", binding } }));
    expect(plan.environments[0].invalid).toEqual(
      binding === "STATIC_FILES" ? [] : ["assets.binding"],
    );
  },
);

it("rechecks saved event approvals before recovery or cleanup", () => {
  const approval = { config: { triggers: { crons: ["5 * * * *"] } }, queues: [] };
  expect(() => assertWorkerEventApproval(approval)).not.toThrow();
  for (const config of [
    { triggers: { crons: ["65 * * * *"] } },
    { queues: { consumers: [{ queue: "unapproved" }] } },
    { ...approval.config, migrations: [{ tag: "v2", deleted_classes: ["Counter"] }] },
  ])
    expect(() => assertWorkerEventApproval({ ...approval, config })).toThrow("Review the Worker");
});

it("uses Cloudflare UTC field rules for both preview and saved approvals", () => {
  const valid = [
    "59 23 LW * *",
    "0 18 * * friL",
    "0 18 * * 6L",
    "0 17 * * 1",
    "*/5 7 * JAN,aug MON-FRI",
    "0 7 15W * *",
    "5 8 * * MON#2",
    "0 0 L * *",
    "0 0 * * 7",
  ];
  const invalid = [
    "0 0 * * 0",
    "0 0 * * 8",
    "0 0 * * 0L",
    "0 0 * * MON#6",
    "0 0 ? * SUN",
    "0 0 32W * *",
    "0 24 * * *",
    "*/0 * * * *",
    "0 0 1 13 *",
    "0 0 * * SUN-8",
  ];
  for (const cron of [...valid, ...invalid]) {
    const config = { triggers: { crons: [cron] } };
    const preview = scan(JSON.stringify({ ...entry, ...config })).environments[0];
    expect(preview.events, cron).toEqual(valid.includes(cron) ? config : undefined);
    const approve = () => assertWorkerEventApproval({ config, queues: [] });
    if (valid.includes(cron)) expect(approve).not.toThrow();
    else expect(approve).toThrow();
  }
});

describe("Worker resource review", () => {
  it("separates proposed resources from declared references without exposing variables", () => {
    const plan = scan(`{
      // JSONC with comments and trailing commas
      "main": "src/entry.ts", "compatibility_date": "2026-07-01",
      "vars": { "TOKEN": "private-value" }, "account_id": "private-account",
      "d1_databases": [{"binding":"DB","database_name":"orders"},{"binding":"OLD","database_id":"old-db"}],
      "kv_namespaces": [{"binding":"CACHE"},{"binding":"OTHER","id":"other-id"}],
      "r2_buckets": [{"binding":"FILES"},{"binding":"BACKUP","bucket_name":"backups"}],
      "env": {"staging":{"kv_namespaces":[{"binding":"TEST"}]}, "empty":{}},
    }`);
    expect(JSON.stringify(plan)).not.toContain("private");
    expect(plan.environments[0].resources).toEqual([
      { kind: "D1", binding: "DB", name: "orders", action: "create" },
      { kind: "D1", binding: "OLD", id: "old-db", action: "reference" },
      { kind: "KV", binding: "CACHE", action: "create" },
      { kind: "KV", binding: "OTHER", id: "other-id", action: "reference" },
      { kind: "R2", binding: "FILES", action: "create" },
      { kind: "R2", binding: "BACKUP", name: "backups", action: "reference" },
    ]);
    expect(plan.environments[1]).toMatchObject({
      environment: "staging",
      invalid: [],
      unsupported: [],
      resources: [{ kind: "KV", binding: "TEST", action: "create" }],
    });
    expect(plan.environments[2]).toMatchObject({
      environment: "empty",
      resources: [],
      invalid: [],
      unsupported: [],
    });
  });

  it("reports integrations and inherited schedules without implying they can be provisioned", () => {
    const plan = scan(
      `
main = "index.ts"
compatibility_date = "2026-07-01"
[triggers]
crons = ["5 * * * *"]
[[env.preview.queues.producers]]
binding = "SEND"
queue = "mail"
[[env.preview.queues.consumers]]
queue = "mail"
[[env.preview.durable_objects.bindings]]
name = "ROOM"
class_name = "ChatRoom"
[[env.preview.services]]
binding = "AUTH"
service = "identity"
`,
      "wrangler.toml",
    );
    expect(plan.environments[1].resources).toEqual([
      { kind: "Service", binding: "AUTH", name: "identity", action: "reference" },
      { kind: "Queue", binding: "SEND", name: "mail", action: "reference" },
      { kind: "Consumer", name: "mail", action: "review" },
      { kind: "Durable Object", binding: "ROOM", name: "ChatRoom", action: "review" },
      { kind: "Cron", name: "5 * * * *", action: "review" },
    ]);
  });

  it("scopes queue bindings, inherits crons and supports disabling schedules for staging", () => {
    const queues = {
      producers: [{ binding: "SEND", queue: "jobs" }],
      consumers: [{ queue: "jobs", max_retries: 2 }],
    };
    const triggers = { crons: ["*/5 * * * *"] };
    const plan = scan(
      JSON.stringify({
        ...entry,
        queues,
        triggers,
        env: { preview: {}, stage: { triggers: { crons: [] } } },
      }),
    );
    expect(plan.environments.map((env) => env.events)).toEqual([
      { queues, triggers },
      { triggers },
      { triggers: { crons: [] } },
    ]);
  });

  it.each(["exports", "migrations"])(
    "reviews inherited %s even with a subset of class bindings",
    (kind) => {
      const names = ["Room", "Counter"];
      const bindings = names.map((class_name) => ({ name: class_name.toUpperCase(), class_name }));
      const declaration =
        kind === "exports"
          ? {
              exports: Object.fromEntries(
                names.map((name) => [name, { type: "durable-object", storage: "sqlite" }]),
              ),
            }
          : { migrations: [{ tag: "v1", new_sqlite_classes: names }] };
      const plan = scan(
        JSON.stringify({
          ...entry,
          ...declaration,
          durable_objects: { bindings },
          env: {
            empty: {},
            subset: { durable_objects: { bindings: bindings.slice(0, 1) } },
            unknown: { durable_objects: { bindings: [{ name: "OTHER", class_name: "Other" }] } },
          },
        }),
      );
      const [, empty, subset, unknown] = plan.environments;
      expect(empty.events).toEqual(declaration);
      expect(empty.resources).toEqual(
        names.map((name) => ({ kind: "Durable Object", name, action: "review" })),
      );
      expect(subset.events).toEqual({
        ...declaration,
        durable_objects: { bindings: [bindings[0]] },
      });
      expect(subset.resources).toContainEqual({
        kind: "Durable Object",
        name: "Counter",
        action: "review",
      });
      expect(unknown.events).toBeUndefined();
      expect(unknown.unsupported).toContain("durable_objects");
    },
  );

  it("reports unsupported settings even alongside unrelated invalid declarations", () => {
    const plan = scan(
      JSON.stringify({
        main: "index.ts",
        vars: { "not-valid": "private" },
        services: [{ binding: "AUTH", service: "identity" }],
        queues: { consumers: [{ queue: "jobs", dead_letter_queue: "private" }] },
        triggers: { crons: ["0 * * * *"] },
        env: { staging: { triggers: null } },
      }),
    );
    const [base, stage] = plan.environments;
    expect(base.invalid).toEqual(["compatibility_date", "vars"]);
    expect(base.unsupported).toEqual(["queues", "services"]);
    expect(stage.invalid).toContain("triggers");
    expect(stage.resources).toEqual([]);
    expect(stage.unsupported).toEqual([]);
    expect(JSON.stringify(plan)).not.toContain("private");
  });

  it("never approves destructive, external or ambiguous Durable Objects or unsupported consumers", () => {
    const durable_objects = { bindings: [{ name: "ROOM", class_name: "Room" }] };
    const migrations = [{ tag: "v1", new_sqlite_classes: ["Room"] }];
    const exports = { Room: { type: "durable-object", storage: "sqlite" } };
    for (const config of [
      { durable_objects, migrations, exports },
      { durable_objects },
      { durable_objects, migrations: [...migrations, { tag: "v2", deleted_classes: ["Room"] }] },
      { durable_objects, exports: { Room: { ...exports.Room, state: "deleted" } } },
      {
        durable_objects: { bindings: [{ ...durable_objects.bindings[0], script_name: "other" }] },
        exports,
      },
      { queues: { consumers: [{ queue: "work", max_batch_size: 101 }] } },
      { queues: { consumers: [{ queue: "work", dead_letter_queue: "private" }] } },
      { triggers: { crons: ["bad"] } },
      { triggers: { crons: ["99 45 * * *"] } },
    ]) {
      const env = scan(JSON.stringify({ ...entry, ...config })).environments[0];
      expect(env.events).toBeUndefined();
      expect(env.unsupported.length + env.invalid.length).toBeGreaterThan(0);
      expect(JSON.stringify(env)).not.toContain("private");
    }
  });

  it("detects duplicate bindings, incomplete declarations and unsupported settings", () => {
    const plan = scan(
      JSON.stringify({
        ...entry,
        vars: { DB: "private" },
        assets: { directory: "dist", binding: "PUBLIC", bad: true },
        kv_namespaces: [{ binding: "DB" }, { binding: "PUBLIC" }],
        d1_databases: [{}],
        queues: { consumers: "broken" },
        routes: ["private"],
        env: { preview: { services: [{}] } },
      }),
      "wrangler.json",
    );
    expect(plan.environments[0]).toMatchObject({
      conflicts: ["DB", "PUBLIC"],
      invalid: ["d1_databases", "queues.consumers"],
      unsupported: ["assets.bad", "routes"],
    });
    expect(plan.environments[1]).toMatchObject({ conflicts: [], invalid: ["services"] });
    expect(JSON.stringify(plan)).not.toContain("private");
  });

  it("flags storage options the publisher cannot reproduce before creation", () => {
    const plan = scan(
      JSON.stringify({ ...entry, r2_buckets: [{ binding: "DATA", jurisdiction: "eu" }] }),
    );
    expect(plan.environments[0].unsupported).toEqual(["r2_buckets.jurisdiction"]);
  });

  it("distinguishes bare Workers, conflicting files and unreadable sources", () => {
    expect(workerPlan([], {})).toBeUndefined();
    expect(workerPlan([{ name: "wrangler.json" }, { name: "wrangler.toml" }], {})).toMatchObject({
      error: "ambiguous",
    });
    expect(workerPlan([{ name: "wrangler.toml" }], {})).toMatchObject({ error: "invalid" });
    expect(scan('{"vars": {"TOKEN": "private')).toEqual({
      file: "wrangler.jsonc",
      error: "invalid",
      environments: [],
    });
    expect(scan("main = ", "wrangler.toml").error).toBe("invalid");
    expect(scan('{"env":{"bad env":{}}}').error).toBe("invalid");
    expect(scan('{"env":{"staging":{"kv_namespaces":[{}]},"staging":{}}}').error).toBe("invalid");
    expect(
      scan('{"vars":[],"assets":{"directory":"public","binding":42}}').environments[0].invalid,
    ).toEqual(["assets.binding", "compatibility_date", "main", "vars"]);
    expect(scan('{"__proto__":{"main":"x"}}').environments[0].invalid).toContain("main");
    expect(scan(" ".repeat(512 * 1024) + "{}").error).toBe("invalid");
  });
});

it("matches every change to inheritance with one admin decision and a fixed Worker identity", () => {
  const linkedWorker = { name: "app", version: "v", fingerprint: "f".repeat(64), secrets: ["KEY"] };
  const previous = { kind: "node" as const, credentialId: "cf", linkedWorker };
  const next = { ...previous, linkedWorker: { ...linkedWorker, secrets: undefined } };
  const action = { name: "KEY", action: "remove" as const };
  const change = { previous, next, secretActions: [action] };
  expect(() => assertWorkerChange(previous, change)).not.toThrow();
  expect(() => assertWorkerChange(next, change, true)).not.toThrow();
  expect(() => assertWorkerChange(previous, { previous, next })).toThrow();
  expect(() => assertWorkerChange(next, { previous: next, next: previous })).toThrow();
  expect(() =>
    assertWorkerChange(previous, { ...change, secretActions: [action, action] }),
  ).toThrow();
  expect(() =>
    assertWorkerChange(previous, {
      ...change,
      next: {
        ...next,
        linkedWorker: { ...next.linkedWorker, name: "another" },
      },
    }),
  ).toThrow();
});

it("reviews linked variable and asset types without returning values", () => {
  const plan = scan(
    JSON.stringify({
      ...entry,
      vars: { TEXT: "hidden", JSON_DATA: { sensitive: "hidden" } },
      assets: { directory: "public", binding: "FILES" },
    }),
  );
  expect(plan.environments[0].bindings).toEqual([
    { name: "TEXT", type: "plain_text" },
    { name: "JSON_DATA", type: "json" },
    { name: "FILES", type: "assets" },
  ]);
  expect(JSON.stringify(plan)).not.toContain("hidden");
});
