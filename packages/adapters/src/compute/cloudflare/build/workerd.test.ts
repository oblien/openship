/**
 * Opt-in, local runtime smoke tests. Use a Miniflare 5 installation:
 *
 *   npm install --prefix /tmp/openship-workers-test miniflare@5.20261208.1
 *   OPENSHIP_TEST_MINIFLARE=/tmp/openship-workers-test/node_modules/miniflare \
 *     vitest run src/compute/cloudflare/build/workerd.test.ts
 *
 * Runs the actual build scripts, Wrangler, vinext and workerd. Fake the Docker
 * exec transport and the Git provider so no cloud account or daemon is needed.
 * Tool packages and the Next.js fixture are installed from the npm registry.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { BUILD_ENV_VARS } from "@repo/core";
import { test, expect, vi } from "vitest";
import { buildCloudflare, type CloudflareBuildRequest, type CloudflareBuildOutput } from "./index";
import { checkout } from "./checkout";
import * as worker from "./worker";

const miniflare = process.env.OPENSHIP_TEST_MINIFLARE;
const smoke = test.skipIf(!miniflare);

async function serve(
  instructions: CloudflareBuildRequest["instructions"],
  files: Record<string, string>,
  check: (get: (url: string) => Promise<string>, output: CloudflareBuildOutput) => Promise<void>,
) {
  const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.url)(miniflare!);
  const dir = mkdtempSync(join(tmpdir(), "cf-smoke-"));
  const archive = zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => ["repo/" + name, strToU8(bytes)]),
    ),
  );
  vi.spyOn(worker, "createWorker").mockResolvedValue({
    remove: async () => {},
    async run(step, script, input) {
      const preload =
        script === checkout
          ? "global.fetch = async () => new Response(Buffer.from('" +
            Buffer.from(archive).toString("base64") +
            "', 'base64'));\n"
          : "";
      const result = spawnSync(
        process.execPath,
        ["--input-type=commonjs", "-e", preload + script],
        {
          cwd: dir,
          input: JSON.stringify(input),
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            npm_config_cache: join(homedir(), ".npm"),
            npm_config_prefer_offline: "true",
          },
          timeout: 180_000,
          maxBuffer: 32 * 1024 ** 2,
        },
      );
      if (result.status !== 0)
        throw result.error ?? new Error([step, result.stdout, result.stderr].join("\n"));
      return result.stdout;
    },
  });
  try {
    const output = await buildCloudflare({
      projectId: "sample",
      deploymentId: "v1",
      instructions,
      signal: new AbortController().signal,
      checkout: async () => ({ method: "archive", url: "https://example.invalid/archive" }),
      buildEnv: { ...BUILD_ENV_VARS, BUILD_MESSAGE: "build-ok" },
      port: 3030,
      progress: () => {},
    });
    const directory = join(dir, "public");
    for (const file of output.assets) {
      mkdirSync(join(directory, file.path, ".."), { recursive: true });
      writeFileSync(join(directory, file.path), file.bytes);
    }
    const modules = output.modules
      .map((m) => ({
        path: join(dir, m.name),
        type: "ESModule",
        contents: Buffer.from(m.bytes).toString("utf8"),
      }))
      .sort(
        (a, b) =>
          Number(b.path === join(dir, output.mainModule!)) -
          Number(a.path === join(dir, output.mainModule!)),
      );
    const runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: output.compatibilityDate,
        compatibilityFlags: output.compatibilityFlags,
        bindings: { RUNTIME_MESSAGE: "runtime-ok" },
        ...(modules.length
          ? { modulesRoot: dir, modules }
          : {
              script: "export default {fetch(){return new Response(null, {status:404});}}",
              modules: true,
            }),
        ...(output.assets.length
          ? {
              assets: {
                directory,
                binding: modules.length ? "ASSETS" : undefined,
                run_worker_first: output.vinext ? ["/*", "!/_next/static/*"] : false,
                routerConfig: { has_user_worker: !!modules.length },
                assetConfig: {
                  not_found_handling: output.spa ? "single-page-application" : "none",
                },
              },
            }
          : {}),
      }),
    );
    try {
      await check(async (url: string) => {
        const response = await runtime.dispatchFetch("https://example.invalid" + url);
        const body = await response.text();
        expect(response.status, body.slice(0, 400)).toBe(200);
        return body;
      }, output);
    } finally {
      await runtime.dispose();
    }
  } finally {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
}

smoke(
  "static site serves generated files and a nested SPA route",
  async () => {
    await serve(
      {
        root: ".",
        kind: "static",
        output: "dist",
        stack: "vite",
        install: "",
        build: 'mkdir dist && echo "$BUILD_MESSAGE" > dist/index.html',
      },
      { "README.md": "hello" },
      async (get) => {
        expect(await get("/")).toContain("build-ok");
        expect(await get("/nested")).toContain("build-ok");
      },
    );
  },
  60_000,
);
smoke(
  "Node HTTP server uses runtime bindings and the selected port",
  async () => {
    await serve(
      {
        root: ".",
        kind: "node",
        output: "",
        stack: "node",
        install: "",
        build: "",
        startCommand: "npm start",
      },
      {
        "package.json": JSON.stringify({ scripts: { start: "node index.js" } }),
        "index.js": `
      require("node:http").createServer((req,res)=>{
        res.end([req.url,process.env.RUNTIME_MESSAGE,process.env.BUILD_MESSAGE??"clean"].join(" "));
      }).listen(Number(process.env.PORT));`,
      },
      async (get) => expect(await get("/node")).toBe("/node runtime-ok clean"),
    );
  },
  210_000,
);
smoke(
  "Next App Router builds through vinext and serves SSR, static assets and an API route",
  async () => {
    await serve(
      {
        root: ".",
        kind: "node",
        output: ".next",
        stack: "nextjs",
        install: "npm i --force",
        build: "npm run build",
      },
      {
        "package.json": JSON.stringify({
          name: "sample",
          private: true,
          scripts: { build: "next build --turbopack" },
          dependencies: { next: "15.5.9", react: "19.2.3", "react-dom": "19.2.3" },
        }),
        "app/layout.jsx":
          "export default function Layout({children}) { return <html><body>{children}</body></html>; }",
        "app/page.jsx":
          'export const dynamic="force-dynamic"; export default function Page() { return <main>SSR {process.env.RUNTIME_MESSAGE}</main>; }',
        "app/api/route.js":
          'export const dynamic="force-dynamic"; export function GET() { return Response.json({message: process.env.RUNTIME_MESSAGE}); }',
      },
      async (get, output) => {
        expect(output.vinext).toBe(true);
        expect(await get("/")).toContain("runtime-ok");
        expect(JSON.parse(await get("/api"))).toEqual({ message: "runtime-ok" });
        const chunk = output.assets.find((asset) => asset.path.endsWith(".js"));
        expect(chunk).toBeDefined();
        expect(await get(chunk!.path)).toBe(Buffer.from(chunk!.bytes).toString("utf8"));
      },
    );
  },
  420_000,
);

smoke(
  "builds an async TypeScript configuration with cf and serves the selected mode",
  async () => {
    await serve(
      {
        root: ".",
        kind: "node",
        output: "",
        stack: "cloudflare-worker",
        wranglerEnv: "staging",
        install: "npm install",
        build: "",
      },
      {
        "package.json": JSON.stringify({
          type: "module",
          devDependencies: { cf: "1.1.0", wrangler: "4.173.1" },
        }),
        "cloudflare.config.ts": `import { bindings, defineConfig } from "cf/config";
      import { label } from "./label.ts";
      export default defineConfig(async ({ mode }) => ({ worker: {
        name: "example", entrypoint: "./index.ts", compatibilityDate: "2026-07-01",
        env: { STAGE: bindings.text(label(mode)), TOKEN: bindings.secret() }
      }}));`,
        "label.ts": "export const label = (mode: string) => 'selected-' + mode",
        "index.ts": "export default {fetch(){return new Response('worker-ok')}}",
      },
      async (get, output) => {
        expect(output.native?.vars).toEqual({ STAGE: "selected-staging" });
        expect(output.cliRequirements?.secrets).toEqual(["TOKEN"]);
        expect(await get("/")).toBe("worker-ok");
      },
    );
  },
  180000,
);
