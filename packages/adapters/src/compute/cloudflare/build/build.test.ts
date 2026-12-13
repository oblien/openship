import {
  readdirSync,
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { zipSync, strToU8 } from "fflate";
import * as workers from "./worker";
import { checkout } from "./checkout";
import { probe, build, collect, install, bundle, bundleNative, bundleCli } from "./scripts";
import { buildCloudflare, type CloudflareBuildRequest } from "./index";
import { decodeOutput } from "./output";

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Exercise the actual embedded worker scripts against temporary, offline fixtures.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cf-worker-"));
  fixtures.push(dir);
  const file = (name: string, data: string) => {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), data);
  };
  const run = (script: string, input: unknown) => {
    const proc = spawnSync(process.execPath, ["--input-type=commonjs", "-e", script], {
      cwd: dir,
      input: JSON.stringify(input),
      env: { PATH: process.env.PATH, HOME: dir },
    });
    if (proc.status !== 0) throw new Error(proc.stderr.toString());
    return proc.stdout;
  };
  return { dir, file, run };
}

test("CLI fallback refuses to link dependencies outside the application", () => {
  const { dir, file, run } = fixture();
  file("source/app/cloudflare.config.ts", "export default {}");
  file("source/node_modules/.bin/npm", "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "source/node_modules/.bin/npm"), 0o755);
  symlinkSync(join(dir, "source/node_modules"), join(dir, "source/app/node_modules"), "dir");
  expect(() => run(bundleCli, { root: "app" })).toThrow(/Build path escapes/);
  expect(readdirSync(join(dir, "source/node_modules"))).toEqual([".bin"]);
});

const frontend = {
  kind: "static",
  stack: "vite",
  root: "app",
  output: "dist",
  install: "",
  build: "",
} as const;
const source = { method: "archive" as const, url: "https://example.invalid/commit?token=one-use" };
const fakeDownload = (files: Record<string, string>) => {
  const archive = zipSync(
    Object.fromEntries(Object.entries(files).map(([key, value]) => [key, strToU8(value)])),
  );
  return (
    "global.fetch = async () => new Response(Buffer.from('" +
    Buffer.from(archive).toString("base64") +
    "', 'base64'));\n" +
    checkout
  );
};

test("chooses native entry modules without guessing between conflicting configurations", () => {
  const { file, run } = fixture();
  const config = { ...frontend, stack: "cloudflare-worker", kind: "node", root: "." };
  file("source/index.js", "export default {}");
  expect(run(probe, config).toString()).toBe("native");
  expect(() => run(bundleNative, { ...config, wranglerEnv: "missing" })).toThrow(
    /requires a Wrangler/,
  );
  file("source/src/index.ts", "export default {}");
  expect(() => run(bundleNative, config)).toThrow(/one index module/);
  file("source/wrangler.toml", 'main = "index.js"');
  file("source/wrangler.json", '{"main":"index.js"}');
  expect(() => run(bundleNative, config)).toThrow(/Keep one Wrangler/);
});

test("rejects removed, renamed, duplicate or redirected storage declarations before packaging", () => {
  const { file, run } = fixture();
  const config = {
    ...frontend,
    stack: "cloudflare-worker",
    kind: "node",
    root: ".",
    wranglerEnv: "stage",
    storage: [{ binding: "DB", kind: "D1", sourceName: "orders" }],
  };
  file("source/index.js", "export default {}");
  expect(() => run(bundleNative, config)).toThrow(/require a Wrangler/);
  file("source/node_modules/wrangler/package.json", '{"main":"index.js"}');
  file(
    "source/node_modules/wrangler/index.js",
    `
    exports.experimental_readRawConfig = ({config}) => ({rawConfig:require(config)});
    exports.unstable_readConfig = () => { throw new Error("Reached packaging"); };
  `,
  );
  const db = { binding: "DB", database_name: "orders" };
  const check = (stage: object) => {
    file("source/wrangler.json", JSON.stringify({ d1_databases: [db], env: { stage } }));
    return () => run(bundleNative, config);
  };
  expect(check({})).toThrow(/missing from the selected/);
  expect(check({ d1_databases: [db, db] })).toThrow(/Review d1_databases/);
  expect(check({ d1_databases: [{ ...db, database_id: "other" }] })).toThrow(/Review d1_databases/);
  expect(check({ d1_databases: [{ ...db, binding: "OTHER" }] })).toThrow(/Review d1_databases/);
  expect(check({ d1_databases: [db] })).toThrow(/Reached packaging/);
  expect(check({ d1_databases: [db], triggers: { crons: ["0 * * * *"] } })).toThrow(
    /Review the Worker queues/,
  );
  expect(() =>
    run(bundleNative, { ...config, events: { triggers: { crons: ["5 * * * *"] } } }),
  ).toThrow(/Review the Worker queues/);
});

test.each(["3.100.0", "4.0.0"])(
  "uses the pinned parser and CLI for incompatible Wrangler %s",
  (version) => {
    const { dir, file, run } = fixture();
    file("source/index.js", "export default {}");
    file("source/wrangler.json", "{}");
    file(
      "source/node_modules/wrangler/package.json",
      JSON.stringify({ version, main: "index.js" }),
    );
    file("source/node_modules/wrangler/index.js", "exports.unstable_readConfig = () => {};");
    // Offline stand-in for npm. The fallback must select both tools from its own prefix.
    file(
      "source/node_modules/.bin/npm",
      '#!/bin/sh\nset -eu\ntest "$1" = install && test "$2" = --prefix && test "$4" = wrangler@4.173.1 || exit 1\n' +
        'mkdir -p "$3/node_modules"\ncp -R ./tool "$3/node_modules/wrangler"\n',
    );
    chmodSync(join(dir, "source/node_modules/.bin/npm"), 0o755);
    file("source/tool/package.json", '{"main":"index.js","version":"4.173.1"}');
    file(
      "source/tool/index.js",
      [
        "exports.experimental_readRawConfig = () => ({ rawConfig: {} });",
        'exports.unstable_readConfig = () => ({ main: "index.js", compatibility_date: "2026-01-01" });',
      ].join("\n"),
    );
    file(
      "source/tool/bin/wrangler.js",
      'require("node:fs").writeFileSync(process.argv[process.argv.indexOf("--outdir")+1] + "/fallback.js", "export default {}");',
    );
    run(bundleNative, { ...frontend, root: ".", stack: "cloudflare-worker", kind: "node" });
    expect(JSON.parse(readFileSync(join(dir, "native.json"), "utf8")).mainModule).toBe(
      "fallback.js",
    );
  },
);

test("rejects a missing or blank asset directory before path resolution", () => {
  const { file, run } = fixture();
  file("source/index.js", "export default {}");
  file("source/node_modules/wrangler/package.json", '{"main":"index.js","version":"4.173.1"}');
  file(
    "source/node_modules/wrangler/index.js",
    [
      "exports.experimental_readRawConfig = () => ({ rawConfig: {} });",
      "exports.unstable_readConfig = ({ config }) => require(config);",
    ].join("\n"),
  );
  for (const directory of [undefined, null, "", " ", 1]) {
    file(
      "source/wrangler.json",
      JSON.stringify({
        main: "index.js",
        compatibility_date: "2026-01-01",
        assets: { directory },
      }),
    );
    expect(() =>
      run(bundleNative, { ...frontend, root: ".", stack: "cloudflare-worker", kind: "node" }),
    ).toThrow(/Set assets.directory/);
  }
});

test("constrains native Worker metadata to managed publication fields", () => {
  const decode = (overrides: Record<string, unknown>) =>
    decodeOutput(
      Buffer.from(
        JSON.stringify({
          mainModule: "app.js",
          files: [{ module: true, path: "app.js", size: 1 }],
          native: {
            compatibilityDate: "2026-05-19",
            compatibilityFlags: [],
            vars: { LABEL: "demo" },
            ...overrides,
          },
        }) + "\nx",
      ),
      "native",
    );
  const output = decode({ account_id: "ignored", bindings: [{ type: "kv_namespace" }] });
  expect(output.native).toEqual({
    compatibilityDate: "2026-05-19",
    compatibilityFlags: [],
    vars: { LABEL: "demo" },
  });
  expect(output.compatibilityFlags).toEqual([]);
  expect(() => decode({ compatibilityFlags: [123] })).toThrow(/compatibility/);
  expect(() => decode({ assets: { binding: "LABEL" } })).toThrow(/Duplicate/);
  expect(() => decode({ assets: { binding: "FILES" } })).toThrow(/assets configuration/);
});

test("checks out a provider archive, restricts output to the app root and handles routing metadata", () => {
  const { dir, run } = fixture();
  run(
    fakeDownload({
      "repo-at-commit/app/dist/index.html": "<main>app</main>",
      "repo-at-commit/app/dist/.env": "no",
      "repo-at-commit/app/dist/.assetsignore": "_worker.js\nprivate/**\n*.html\n!index.html",
      "repo-at-commit/app/dist/_worker.js": "secret worker code",
      "repo-at-commit/app/dist/private/internal.json": "internal",
      "repo-at-commit/app/dist/draft.html": "draft",
      "repo-at-commit/app/dist/.well-known/hello": "yes",
      "repo-at-commit/app/dist/_headers": "/*\n  X-Test: test",
      "repo-at-commit/app/dist/_redirects": "/old /first",
      "repo-at-commit/app/private": "outside",
    }),
    source,
  );
  const root = join(dir, "source/app");
  symlinkSync("../private", join(root, "dist/link"));
  symlinkSync("..", join(root, "escape"));
  const output = decodeOutput(run(collect, frontend), "static");
  expect(output.assets.map((a) => a.path).sort()).toEqual(["/.well-known/hello", "/index.html"]);
  expect(output).toMatchObject({
    headers: "/*\n  X-Test: test",
    redirects: "/old /first",
    spa: true,
    modules: [],
  });
  expect(() => run(collect, { ...frontend, output: "escape" })).toThrow(/escapes/);
});
test("Git providers fetch the approved SHA and discard the authorization header before checkout", () => {
  const { run } = fixture();
  const fakeGit = `
    const cp = require("node:child_process");
    const calls = [];
    cp.spawnSync = (file, args, opts) => {
      const cmd = args.find(arg => ["init", "fetch", "rev-parse", "checkout"].includes(arg));
      if (file !== "git" || !cmd) throw new Error("Unexpected subprocess");
      if (cmd === "init") require("node:fs").mkdirSync("source");
      calls.push({cmd, args, header: opts.env.GIT_CONFIG_KEY_0,
        authenticated: opts.env.GIT_CONFIG_VALUE_0 === "Authorization: Basic " + Buffer.from("git:private-grant").toString("base64")});
      return {status:0, stdout: cmd === "rev-parse" ? "a".repeat(40) : ""};
    };
    process.once("beforeExit", () => process.stdout.write(JSON.stringify(calls)));
  `;
  const grant = {
    method: "git",
    url: "https://git.example.invalid/org/repo.git",
    commit: "a".repeat(40),
    auth: { username: "git", token: "private-grant" },
  };
  const result = run(fakeGit + checkout, grant).toString();
  expect(result).not.toContain(grant.auth.token);
  expect(JSON.parse(result)).toMatchObject([
    { cmd: "init", authenticated: false },
    {
      cmd: "fetch",
      authenticated: true,
      header: "http." + grant.url + ".extraHeader",
      args: expect.arrayContaining(["http.followRedirects=false", "--depth=1", grant.url, grant.commit]),
    },
    { cmd: "rev-parse", authenticated: false },
    {
      cmd: "checkout",
      authenticated: false,
      args: expect.arrayContaining(["--detach", grant.commit]),
    },
  ]);
  expect(() => fixture().run(fakeGit + checkout, { ...grant, commit: "b".repeat(40) })).toThrow(
    /check out/,
  );
});

test("rejects unsafe or unfixed checkout paths without printing grants", () => {
  const { run } = fixture();
  const bad = [
    () => run(fakeDownload({ "repo/../private": "no" }), source),
    () => run(checkout, { ...source, method: "git", commit: "main" }),
    () => run(checkout, { ...source, url: "http://example.invalid/?token=one-use" }),
  ];
  for (const fn of bad) {
    expect(fn).toThrow(/checkout|check out/i);
    expect(fn).not.toThrow(/one-use/);
  }
});

test("supports a compiled Node HTTP file and passes the selected port to Cloudflare", () => {
  const { dir, file, run } = fixture();
  file("source/package.json", JSON.stringify({ scripts: { start: "node dist/server.js" } }));
  file("source/dist/server.js", "console.log('not executed');");
  // The fake npm binary records the dry-run input instead of contacting a registry.
  file(
    "source/node_modules/.bin/npm",
    '#!/bin/sh\nset -eu\ncd "$(dirname "$(find . -name wrangler.json)")"\nmkdir ../../compiled\ncp worker.mjs ../../compiled/worker.js\ncp port.mjs ../../compiled/port.mjs\n',
  );
  const cfg = {
    ...frontend,
    root: ".",
    kind: "node",
    stack: "node",
    startCommand: "npm start",
    port: 8090,
  };
  expect(run(probe, cfg).toString()).toBe("node");
  run("require('node:fs').chmodSync('source/node_modules/.bin/npm',0o755);\n" + bundle, cfg);
  const output = decodeOutput(run(collect, cfg), "node");
  expect(output.mainModule).toBe("worker.js");
  expect(output.compatibilityFlags).toContain("nodejs_compat");
  const contents = readFileSync(join(dir, "compiled/worker.js"), "utf8");
  expect(contents).toContain('from "cloudflare:node"');
  expect(contents).toContain("httpServerHandler");
  expect(contents).toContain("../dist/server.js");
  expect(readFileSync(join(dir, "compiled/port.mjs"), "utf8")).toContain("8090");
});

test("Next projects select vinext or their existing OpenNext adapter, preserving custom build hooks", () => {
  const { file, run, dir } = fixture();
  const script = "echo preparing && next build --turbopack";
  file(
    "source/package.json",
    JSON.stringify({ dependencies: { next: "15" }, scripts: { build: script } }),
  );
  const cfg = { ...frontend, root: ".", kind: "node", stack: "nextjs" };
  expect(run(probe, cfg).toString()).toBe("vinext");
  run(build, {
    ...cfg,
    kind: "vinext",
    build: 'echo "$PUBLIC_VALUE" > build.txt',
    env: { PUBLIC_VALUE: "present" },
  });
  expect(readFileSync(join(dir, "source/build.txt"), "utf8")).toBe("present\n");
  expect(JSON.parse(readFileSync(join(dir, "source/package.json"), "utf8")).scripts.build).toBe(
    "echo preparing && vite build",
  );
  file(
    "source/package.json",
    JSON.stringify({ dependencies: { next: "15", "@opennextjs/cloudflare": "1" } }),
  );
  expect(run(probe, cfg).toString()).toBe("opennext");
  expect(run(probe, { ...cfg, kind: "static" }).toString()).toBe("static");
});

test("packages vinext's generated ES modules, browser assets and headers, rejecting missing bindings", () => {
  const { file, run } = fixture();
  const root = "source/app/.cloudflare/output/v1/workers/default/";
  const config = {
    manifest: { mainModule: "index.js" },
    compatibilityDate: "2026-07-01",
    env: { ASSETS: {}, IMAGES: {} },
  };
  file(root + "worker.config.json", JSON.stringify(config));
  file(root + "bundle/index.js", 'import "./ssr/module.js";');
  file(root + "bundle/ssr/module.js", "export const value = 1;");
  file(root + "bundle/index.js.map", "not public");
  file(root + "assets/_next/static/chunk.js", "console.log(1);");
  file(root + "assets/_headers", "/_next/static/*\n  Cache-Control: immutable");
  const cfg = { ...frontend, kind: "vinext" };
  const output = decodeOutput(run(collect, cfg), "vinext");
  expect(output.modules.map((m) => m.name).sort()).toEqual(["index.js", "ssr/module.js"]);
  expect(output.assets.map((a) => a.path)).toEqual(["/_next/static/chunk.js"]);
  expect(output).toMatchObject({
    mainModule: "index.js",
    next: true,
    vinext: true,
    compatibilityDate: config.compatibilityDate,
  });
  file(
    root + "worker.config.json",
    JSON.stringify({ ...config, env: { DATABASE: { type: "d1" } } }),
  );
  expect(() => run(collect, cfg)).toThrow(/Unsupported vinext bindings: DATABASE/);
});

function request(): CloudflareBuildRequest {
  return {
    instructions: { ...frontend, install: "npm ci", build: "npm run build" },
    projectId: "app",
    deploymentId: "release",
    checkout: vi.fn(async () => source),
    signal: new AbortController().signal,
    buildEnv: { BUILD_ONLY: "secret" },
    progress: vi.fn(),
    onPhaseMeasured: vi.fn(),
  };
}
const raw = Buffer.from(
  JSON.stringify({ files: [{ module: false, path: "index.html", size: 2 }] }) + "\nok",
);
test("sends temporary checkout grants and build variables only to their respective phases", async () => {
  const input = request();
  const remove = vi.fn(async () => {});
  const run = vi.fn(async (_step: string, script: string, _input: unknown) =>
    script === probe ? Buffer.from("static") : script === collect ? raw : Buffer.alloc(0),
  );
  vi.spyOn(workers, "createWorker").mockResolvedValue({ run, remove });
  const output = await buildCloudflare(input);
  expect(output.assets[0]?.path).toBe("/index.html");
  expect(run.mock.calls.map((call) => call[1])).toEqual([checkout, probe, install, build, collect]);
  for (const [, script, args] of run.mock.calls) {
    expect(JSON.stringify(args).includes("one-use")).toBe(script === checkout);
    expect(JSON.stringify(args).includes("secret")).toBe(script === build || script === install);
  }
  expect(input.onPhaseMeasured).toHaveBeenCalledWith("sourceCheckout", expect.any(Number));
  expect(remove).toHaveBeenCalledOnce();
});
test("always tears down the worker on cancellation and rejects traversal before provisioning", async () => {
  const input = request();
  const controller = new AbortController();
  const remove = vi.fn(async () => {});
  const run = vi.fn(async () => {
    controller.abort();
    throw new Error("Cancelled");
  });
  const create = vi.spyOn(workers, "createWorker").mockResolvedValue({ run, remove });
  await expect(buildCloudflare({ ...input, signal: controller.signal })).rejects.toThrow(
    "Cancelled",
  );
  expect(remove).toHaveBeenCalledOnce();
  await expect(
    buildCloudflare({ ...input, instructions: { ...frontend, root: "../" } }),
  ).rejects.toThrow("relative");
  expect(create).toHaveBeenCalledOnce();
});

test("untrusted build output cannot smuggle traversal, duplicate entries or truncated content", () => {
  for (const path of ["../index.html", "/etc/passwd", "a\\b", "a\0b"]) {
    expect(() =>
      decodeOutput(
        Buffer.from(JSON.stringify({ files: [{ path, size: 0, module: false }] }) + "\n"),
        "static",
      ),
    ).toThrow(/Invalid/);
  }
  expect(() => decodeOutput(raw.subarray(0, -1), "static")).toThrow(/Invalid/);
  const file = { path: "index.html", size: 0, module: false };
  expect(() =>
    decodeOutput(Buffer.from(JSON.stringify({ files: [file, file] }) + "\n"), "static"),
  ).toThrow(/Invalid/);
  expect(() => decodeOutput(raw, "node")).toThrow(/entry module/);
});
