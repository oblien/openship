import { execFileSync, spawn } from "node:child_process";
import { runInNewContext } from "node:vm";
import * as crypto from "node:crypto";
import { httpTemplate } from "./templates";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { unpackBuildInput } from "../../../../test/helpers/codebuild-input";

it("builds a Next SSR app and serves requests from its extracted Lambda package", async () => {
  const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../..");
  // Building beneath the workspace also exercises Next's nested monorepo trace.
  const checkout = mkdtempSync(join(workspace, ".aws-ssr-fixture-"));
  const staged = mkdtempSync(join(tmpdir(), "aws-next-stage-"));
  const app = join(checkout, "openship-source", "web");
  const unpacked = join(staged, "runtime");
  try {
    mkdirSync(join(app, "pages"), { recursive: true });
    mkdirSync(join(app, "public"));
    writeFileSync(
      join(app, "package.json"),
      JSON.stringify({
        name: "http-fixture",
        private: true,
        dependencies: { next: "*" },
        scripts: { start: "next start --port 3000" },
      }),
    );
    writeFileSync(
      join(app, "next.config.js"),
      "module.exports = { outputFileTracingRoot: " +
        JSON.stringify(workspace) +
        ", experimental: {cpus: 1} }",
    );
    writeFileSync(
      join(app, "pages/index.js"),
      `
export function getServerSideProps({ query }) { return { props: { name: String(query.name) } }; }
export default function Page({ name }) { return <main>{name}</main> }
`,
    );
    writeFileSync(
      join(app, "pages/catalog.js"),
      `
export function getStaticProps() { return { props: { label: "public catalog" } }; }
export default function Catalog({ label }) { return <main>{label}</main> }
`,
    );
    writeFileSync(
      join(app, "pages/account.js"),
      `
export function getServerSideProps({ req, res }) {
  res.setHeader("Cache-Control", "public, s-maxage=600");
  res.setHeader("Set-Cookie", ["first=1; HttpOnly", "second=2; HttpOnly"]);
  return { props: { cookie: req.headers.cookie || "anonymous" } };
}
export default function Account({ cookie }) { return <main>{cookie}</main> }
`,
    );
    mkdirSync(join(app, "app/api/echo"), { recursive: true });
    mkdirSync(join(app, "app/dynamic"));
    writeFileSync(
      join(app, "app/layout.js"),
      "export default function Layout({ children }) { return <html><body>{children}</body></html> }",
    );
    writeFileSync(
      join(app, "app/dynamic/page.js"),
      `
export const dynamic = "force-dynamic";
export default async function Page({ searchParams }) { return <article>{(await searchParams).name}</article> }
`,
    );
    writeFileSync(
      join(app, "app/api/echo/route.js"),
      `
export async function POST(request) {
  return Response.json({ body: await request.text(), cookie: request.headers.get('cookie'), phase: [process.env.BUILD_MARKER, process.env.RUNTIME_MARKER, process.env.SHARED_PHASE] });
}
`,
    );
    writeFileSync(
      join(app, "package-lock.json"),
      JSON.stringify({ name: "http-fixture", lockfileVersion: 3, packages: {} }),
    );
    writeFileSync(
      join(app, "pages/revalidated.js"),
      `
export function getStaticProps() { return { props: {}, revalidate: 30 }; }
export default function Page() { return <main>revalidated by Next</main> }
`,
    );
    writeFileSync(join(app, "public/probe.txt"), "public fixture");
    writeFileSync(
      join(staged, "aws"),
      `#!/bin/sh
set -eu
if [ "$1" = s3api ]; then
  case "$2" in
    get-object) test -f "$STAGED/cache.zip" || exit 1; cp "$STAGED/cache.zip" "$9"; echo '{"ETag":"fixture"}' ;;
    put-object) cp "$8" "$STAGED/cache.zip" ;;
    *) exit 2 ;;
  esac
  exit 0
fi
case "$4" in
  */environment.json) echo '{"BUILD_MARKER":"built","SHARED_PHASE":"shared"}' > "$4" ;;
  */app.zip) cp "$3" "$STAGED/app.zip" ;;
  */delivery.json) cp "$3" "$STAGED/delivery.json" ;;
  */browser/) mkdir -p "$STAGED/browser-assets"; cp -R "$3/." "$STAGED/browser-assets" ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    const spec = unpackBuildInput(
      checkout,
      "bucket",
      "release",
      {
        root: "web",
        stack: "node",
        kind: "node",
        pageCache: true,
        output: "dist",
        install: "",
        build: 'test "$BUILD_MARKER" = built && test "$SHARED_PHASE" = shared && test -z "${RUNTIME_MARKER+x}" && next build --webpack',
        startCommand: "npm start",
      },
      "staging/build-cache/fixture",
    );
    const bin = join(workspace, "node_modules/.bin");
    const buildEnv = {
      ...process.env,
      PATH: [staged, bin, process.env.PATH].join(delimiter),
      NEXT_TELEMETRY_DISABLED: "1",
      CODEBUILD_SRC_DIR: checkout,
      STAGED: staged,
    };
    const first = await runBuild(spec.phases.build.commands[0], buildEnv);
    expect(first).toContain("Saved build cache");
    rmSync(join(app, ".next"), { recursive: true });
    writeFileSync(
      join(app, "pages/catalog.js"),
      `
export function getStaticProps() { return { props: { label: "updated catalog" } }; }
export default function Catalog({ label }) { return <main>{label}</main> }
`,
    );
    const second = await runBuild(spec.phases.build.commands[0], buildEnv);
    expect(second).toContain("Restored build cache");
    expect(second).toContain("Prepared HTTP server:");
    execFileSync("python3", ["-m", "zipfile", "-e", join(staged, "app.zip"), unpacked]);
    rmSync(checkout, { recursive: true, force: true });
    const reserve = createServer();
    reserve.listen(0, "127.0.0.1");
    await once(reserve, "listening");
    const address = reserve.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test port");
    await new Promise<void>((done) => reserve.close(() => done()));
    const endpoint = "127.0.0.1:" + address.port;
    const child = spawn(process.execPath, ["openship-bootstrap.mjs"], {
      cwd: unpacked,
      env: {
        PATH: process.env.PATH,
        AWS_LAMBDA_HTTP_ENDPOINT: endpoint,
        RUNTIME_MARKER: "served",
        SHARED_PHASE: "shared",
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    child.stdout.on("data", (data) => {
      logs += data;
    });
    child.stderr.on("data", (data) => {
      logs += data;
    });
    const stopped = once(child, "exit");
    try {
      await expect
        .poll(
          async () => {
            if (child.exitCode !== null) throw new Error(logs);
            return fetch("http://" + endpoint + "/probe.txt")
              .then((r) => r.text())
              .catch(() => "");
          },
          { timeout: 15000 },
        )
        .toBe("public fixture");
      // Run the deployed viewer function, send misses to the real extracted app,
      // and apply the deployed CloudFront policy to the resulting HTML response.
      const template = httpTemplate("bucket", "us-east-1", "app.test", "/_next/static", "release");
      const policy = template.Resources.PageCache!.Properties.CachePolicyConfig;
      expect(policy).toMatchObject({ MinTTL: 0, DefaultTTL: 0, MaxTTL: 60 });
      if (!("PageRequests" in template.Resources)) throw new Error("Missing CloudFront page viewer");
      let edgeRelease: string | undefined = "release";
      const viewer = runInNewContext(
        template.Resources.PageRequests!.Properties.FunctionCode.replace("import cf from 'cloudfront';", "") + ";handler",
        {
          cf: { kvs: () => ({ get: async () => {
            if (!edgeRelease) throw new Error("Store unavailable");
            return edgeRelease;
          } }) },
          require: (name: string) => {
            expect(name).toBe("crypto");
            return crypto;
          },
        },
      );
      const pages = new Map<string, string>();
      let misses = 0;
      async function visit(
        path: string,
        headers: Record<string, string> = {},
        releaseKey?: string,
      ) {
        const url = new URL(path, "http://" + endpoint);
        const request = await viewer({
          context: { requestId: crypto.randomUUID() },
          request: {
            method: "GET",
            uri: url.pathname,
            querystring: Object.fromEntries(url.searchParams),
            cookies: headers.cookie ? { session: { value: headers.cookie } } : {},
            headers: Object.fromEntries(
              Object.entries({ host: "shop.example", accept: "text/html", ...headers }).map(
                ([key, value]) => [key, { value }],
              ),
            ),
          },
        });
        const key = releaseKey ?? request.headers["x-openship-page-key"].value;
        const id = path + ":" + key;
        if (pages.has(id)) return { body: pages.get(id)!, cached: true };
        misses++;
        const response = await fetch(url, { headers: { ...headers, "x-openship-page-key": key } });
        const control = response.headers.get("cache-control") ?? "";
        const body = await response.text();
        if (/s-maxage=\d+/.test(control) && !/private|no-store|no-cache/.test(control))
          pages.set(id, body);
        return { body, cached: false, control, cookies: response.headers.getSetCookie() };
      }
      const catalog = await visit("/catalog");
      expect(catalog.body).toContain("updated catalog");
      expect(catalog.control).toContain("s-maxage=60");
      expect((await visit("/catalog")).cached).toBe(true);
      expect(misses).toBe(1);
      // A missing store value or a new edge generation paired with the old origin must fail closed.
      edgeRelease = undefined;
      expect((await visit("/catalog")).control).toMatch(/private/);
      edgeRelease = "next-release";
      expect((await visit("/catalog")).control).toMatch(/private/);
      edgeRelease = "release";
      for (const headers of [
        { cookie: "preview=1" },
        { authorization: "Bearer fixture" },
        { rsc: "1" },
        { "next-action": "action" },
        { "x-tenant": "other" },
      ] as Record<string, string>[]) {
        expect((await visit("/catalog", headers)).control).toMatch(/private/);
      }
      expect((await visit("/catalog?preview=1")).control).toMatch(/private/);
      expect((await visit("/catalog", {}, "next-release/" + "a".repeat(64))).control).toMatch(
        /private/,
      );
      expect((await visit("/revalidated")).control).toMatch(/private/);
      const account = await visit("/account", { cookie: "session=one" });
      expect(account.body).toContain("session=one");
      expect(account.cookies).toHaveLength(2);
      expect((await visit("/account")).control).toMatch(/private/);
      expect((await visit("/account")).cached).toBe(false);
      expect((await visit("/dynamic")).control).toMatch(/private|no-store/);
      const response = await fetch("http://" + endpoint + "/api/echo", {
        method: "POST",
        headers: { cookie: "session=fixture" },
        body: "request body",
      });
      expect(await response.json()).toEqual({ body: "request body", cookie: "session=fixture", phase: [null, "served", "shared"] });
      for (const name of ["first-request", "second-request"]) {
        const html = await (await fetch("http://" + endpoint + "/?name=" + name)).text();
        expect(html).toContain("<main>" + name + "</main>");
        const appHtml = await (await fetch("http://" + endpoint + "/dynamic?name=" + name)).text();
        expect(appHtml).toContain("<article>" + name + "</article>");
        const script = html.match(/src="(\/_next\/static\/[^"]+\.js)"/)?.[1];
        expect(script).toBeTruthy();
        expect(
          existsSync(join(staged, "browser-assets", script!.slice("/_next/static/".length))),
        ).toBe(true);
        expect((await fetch("http://" + endpoint + script)).status).toBe(200);
      }
    } finally {
      child.kill();
      await Promise.race([stopped, sleep(5000)]);
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(staged, { recursive: true, force: true });
  }
}, 240_000);

async function runBuild(command: string, env: NodeJS.ProcessEnv) {
  const build = spawn("bash", ["-e", "-c", command], {
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  build.stdout.on("data", (data) => {
    log += data;
  });
  build.stderr.on("data", (data) => {
    log += data;
  });
  // Stop the entire fixture, including Next workers, before removing the checkout.
  const timeout = setTimeout(() => {
    if (build.pid) process.kill(-build.pid, "SIGKILL");
  }, 180_000);
  try {
    const [status, signal] = await once(build, "close");
    if (status !== 0)
      throw new Error("Fixture build exited with " + (signal ?? status) + "\n" + log);
    return log;
  } finally {
    clearTimeout(timeout);
  }
}
