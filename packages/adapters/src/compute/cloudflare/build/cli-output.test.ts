import { expect, it } from "vitest";
import { readCliWorker } from "./cli-output";
import { decodeOutput } from "./output";

const worker = {
  name: "example",
  compatibilityDate: "2026-07-01",
  manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } },
  env: {
    STAGE: { type: "text", value: "staging" },
    KEY: { type: "secret" },
    JOBS: { type: "queue", name: "orders" },
    FILES: { type: "r2", name: "files" },
    DB: { type: "d1", name: "orders" },
    CACHE: { type: "kv", id: "a".repeat(32) },
    ROOM: { type: "durable-object", worker: "example", exportName: "Room" },
  },
  exports: { Room: { type: "durable-object", storage: "sqlite" } },
  triggers: [
    { type: "queue", name: "orders", maxBatchSize: 5 },
    { type: "scheduled", schedule: "0 * * * *" },
  ],
};
const cli = { root: { buildContext: { mode: "stage", isPreview: false } }, worker };
it("separates cf requirements from build values and translates event settings", () => {
  const env = { ...worker.env, ASSETS: { type: "assets" } };
  const { requirements, settings } = readCliWorker(
    { ...cli, assets: true, worker: { ...worker, env } },
    "stage",
  );
  expect(settings.vars).toEqual({ STAGE: "staging" });
  expect(JSON.stringify(requirements)).not.toContain("staging");
  expect(requirements.secrets).toEqual(["KEY"]);
  expect(requirements.bindings).toEqual([
    { name: "STAGE", type: "plain_text" },
    { name: "ASSETS", type: "assets" },
  ]);
  expect(requirements.storage.map((s) => s.kind)).toEqual(["R2", "D1", "KV"]);
  expect(requirements.events).toMatchObject({
    queues: {
      producers: [{ binding: "JOBS", queue: "orders" }],
      consumers: [{ queue: "orders", max_batch_size: 5 }],
    },
    durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
    triggers: { crons: ["0 * * * *"] },
  });
});
it.each([
  { domains: ["example.org"] },
  { triggers: [{ type: "fetch" }] },
  { triggers: [{ type: "queue", name: "orders", deadLetterQueue: "dlq" }] },
  { env: { CACHE: { type: "r2", jurisdiction: "eu" } } },
  { env: { OTHER: { type: "worker" } } },
  { env: { ROOM: { type: "durable-object", worker: "another", exportName: "Room" } } },
])("rejects unsupported declarations instead of discarding %j", (fields) => {
  expect(() => readCliWorker({ ...cli, worker: { ...worker, ...fields } }, "stage")).toThrow();
});
it("requires the selected mode, complete module set and production output", () => {
  expect(() => readCliWorker(cli)).toThrow(/mode/);
  expect(() => readCliWorker({ ...cli, root: { buildContext: { isPreview: true } } })).toThrow(
    /mode/,
  );
  const raw = Buffer.from(JSON.stringify({ cli, mainModule: "index.js", files: [] }) + "\n");
  expect(() => decodeOutput(raw, "cf", "stage")).toThrow(/missing a declared/);
});

it("resolves partial Vite bundles without uploading source maps or unrecognized files", () => {
  const manifest = { type: "partial", mainModule: "index.js", modules: {} };
  function bundle(paths: string[]) {
    const files = paths.map((path) => ({ path, module: true, size: 1 }));
    const raw = { cli: { ...cli, worker: { ...worker, manifest } }, mainModule: "index.js", files };
    return decodeOutput(
      Buffer.from(JSON.stringify(raw) + "\n" + "x".repeat(paths.length)),
      "cf",
      "stage",
    );
  }
  expect(bundle(["index.js", "a/chunk.mjs", "index.js.map"]).modules.map((m) => m.name)).toEqual([
    "index.js",
    "a/chunk.mjs",
  ]);
  expect(() => bundle(["index.js", ".env"])).toThrow(/undeclared/);
});

it("matches Cloudflare output module types and preserves query redaction", () => {
  const manifest = {
    ...worker.manifest,
    modules: {
      ...worker.manifest.modules,
      "index.js.map": { type: "sourcemap" },
      "x.wasm": { type: "wasm" },
      "lib.cjs": { type: "cjs" },
    },
  };
  const observability = {
    enabled: true,
    redactQueryString: true,
    headSamplingRate: 0.5,
    logs: { invocationLogs: false },
    traces: { headSamplingRate: 0 },
  };
  const files = ["index.js", "x.wasm", "lib.cjs"].map((path) => ({ path, module: true, size: 1 }));
  const raw = {
    cli: { ...cli, worker: { ...worker, manifest, observability } },
    mainModule: "index.js",
    files,
  };
  const bundle = decodeOutput(Buffer.from(JSON.stringify(raw) + "\nxxx"), "cf", "stage");
  expect(bundle.modules.map((m) => m.contentType)).toEqual([
    "application/javascript+module",
    "application/wasm",
    "application/javascript",
  ]);
  expect(bundle.native?.observability).toEqual({
    enabled: true,
    redact_query_string: true,
    head_sampling_rate: 0.5,
    logs: { invocation_logs: false },
    traces: { head_sampling_rate: 0 },
  });
  observability.headSamplingRate = 2;
  expect(() => readCliWorker(raw.cli, "stage")).toThrow(/headSamplingRate/);
});

it("rejects missing and blank Durable Object owners, even if both names match", () => {
  for (const name of ["", undefined, "example"]) {
    const env = {
      ROOM: { type: "durable-object", worker: name === "" ? "" : undefined, exportName: "Room" },
    };
    expect(() => readCliWorker({ ...cli, worker: { ...worker, name, env } }, "stage")).toThrow(
      /resource name/,
    );
  }
});

it("never reflects an unsupported setting or binding name in preview errors", () => {
  for (const fields of [{ PRIVATE: true }, { env: { PRIVATE: { type: "unsupported" } } }]) {
    expect(() => readCliWorker({ ...cli, worker: { ...worker, ...fields } }, "stage")).toThrow(
      /^Unsupported (?!.*PRIVATE)/,
    );
  }
  expect(() => decodeOutput(Buffer.from('{"multipleWorkers":true}\n'), "cf")).toThrow(
    /single default Worker/,
  );
});
