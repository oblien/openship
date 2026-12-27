/**
 * What the edge counts, against a real OpenResty.
 *
 * `site_logger.lua` runs only inside nginx, so the text checks in
 * `site-logger-privacy.test.ts` cannot tell whether an id leaves the edge in a path key.
 * This drives the shipped scripts and reads the result back the way the API does, through
 * `/analytics/geo`. Slow routes also need it: the format of the upstream time variables
 * (one value per attempt, "-" for a missing header) is nginx behaviour.
 *
 * Skips without a reachable daemon, FAILS under RUN_DOCKER_E2E=1 (what CI sets).
 * See test/helpers/docker-e2e.ts.
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DockerRuntime } from "@repo/adapters";
import type Dockerode from "dockerode";
import { describeDockerE2E, requireDocker } from "../helpers/docker-e2e";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const LUA_SRC = join(REPO_ROOT, "packages/adapters/src/infra/lua");
const LUA_DEST = "/usr/local/openresty/site/lualib/openship";

const CONF = `
events {}
http {
    lua_package_path "/usr/local/openresty/site/lualib/?.lua;;";
    lua_shared_dict analytics 8m;
    lua_shared_dict request_data 8m;
    lua_shared_dict rules 1m;
    lua_shared_dict visitors 1m;
    server {
        listen 80;
        log_by_lua_file ${LUA_DEST}/site_logger.lua;
        proxy_read_timeout 2s;
        location / {
            proxy_pass http://127.0.0.1:8081;
            proxy_buffering off;
        }
        # Tries a second upstream when the first one hangs up.
        location = /retried {
            proxy_pass http://127.0.0.1:8081;
            proxy_intercept_errors on;
            recursive_error_pages on;
            error_page 502 = @second;
        }
        location @second {
            rewrite ^ /slow break;
            proxy_pass http://127.0.0.1:8081;
        }
        location = /static { return 200 "no app involved"; }
    }
    server {
        listen 8081;
        location / { return 204; }
        location ~ ^/slow { content_by_lua_block { ngx.sleep(1.2) ngx.say("done") } }
        location = /hangs { content_by_lua_block { ngx.sleep(4) } }
        location = /retried { content_by_lua_block { ngx.sleep(1.1) ngx.exit(444) } }
        location = /stream {
            content_by_lua_block {
                ngx.header["Content-Type"] = "text/event-stream"
                ngx.say("data: open") ngx.flush(true)
                ngx.sleep(1.5) ngx.say("data: closed")
            }
        }
    }
    server {
        listen 9145;
        location / { content_by_lua_file ${LUA_DEST}/mgmt_api.lua; }
    }
}`;

describeDockerE2E("site_logger.lua, real OpenResty", () => {
  let runtime: DockerRuntime;
  let container: Dockerode.Container | undefined;
  let site = "";
  let mgmt = "";

  async function configure(projectId?: string) {
    const res = await fetch(`${mgmt}/analytics/config`, {
      method: "POST",
      body: JSON.stringify({ hosts: [{ host: "127.0.0.1", paths: Boolean(projectId), projectId }] }),
    });
    expect(res.ok).toBe(true);
  }

  beforeAll(async () => {
    await requireDocker();
    runtime = await DockerRuntime.create({ transport: "socket" });
    const dockerfile = await readFile(join(REPO_ROOT, "apps/edge/Dockerfile"), "utf8");
    const image = dockerfile.match(/^FROM\s+(\S+)/m)![1];
    await runtime.pullImage(image);

    const files: Record<string, string> = { "/usr/local/openresty/nginx/conf/nginx.conf": CONF };
    for (const name of ["site_logger.lua", "mgmt_api.lua", "rules_lib.lua", "geo_country.lua"]) {
      files[`${LUA_DEST}/${name}`] = await readFile(join(LUA_SRC, name), "utf8");
    }
    // Heredocs, not a bind mount: a remote daemon cannot see this checkout.
    const script =
      `mkdir -p ${LUA_DEST}\n` +
      Object.entries(files)
        .map(([path, body]) => `cat > ${path} <<'OSH_EOF'\n${body}\nOSH_EOF\n`)
        .join("") +
      `exec openresty -g 'daemon off;'\n`;

    const loopback = [{ HostIp: "127.0.0.1", HostPort: "" }];
    container = await runtime.docker.createContainer({
      Image: image,
      Entrypoint: ["sh", "-c"],
      // Keep each argv entry below Linux's per-string limit.
      Cmd: ['printf "%s" "$@" | sh', "openship-e2e", ...script.match(/[\s\S]{1,32768}/g)!],
      ExposedPorts: { "80/tcp": {}, "9145/tcp": {} },
      HostConfig: { PortBindings: { "80/tcp": loopback, "9145/tcp": loopback } },
    });
    await container.start();
    const { Ports } = (await container.inspect()).NetworkSettings;
    site = `http://127.0.0.1:${Ports["80/tcp"]![0].HostPort}`;
    mgmt = `http://127.0.0.1:${Ports["9145/tcp"]![0].HostPort}`;
    await vi.waitFor(async () => expect((await fetch(`${mgmt}/status`)).ok).toBe(true), {
      timeout: 15_000,
      interval: 200,
    });
    await configure("prj_first");
  }, 300_000);

  afterAll(async () => {
    await container?.remove({ force: true }).catch(() => {});
    await runtime?.dispose().catch(() => {});
  });

  it("collapses whole ids in Top Paths and keeps route names", async () => {
    const paths = [
      "/orders/48219/items/7",
      "/orders/48219.html",
      // One UUID starts with a digit and one with a letter: only the second used to collapse.
      "/runs/4f1c2d3e-1111-4222-8333-abcdefabcdef",
      "/runs/af1c2d3e-1111-4222-8333-abcdefabcdef",
      "/api/collections/notes/records/q4s6p5dgz5tbq1c",
      "/invite/V1StGXR8_Z5jdHi6B-myT",
      "/customers/cus_NffrFeUfNV2Hib",
      "/customers/cus_NffrFeUfNVxHib",
      "/runs/abcdefabcdefabcdefabcdef",
      "/runs/1234abcd5678ef901234abcd",
      "/runs/x7g8yvazq1lmpd82cfm6zv2n",
      "/invite/VxStGXRl_ZfjdHiwB-myT",
      "/invite/invitation-confirmation-Xy7Kq2Lm",
      "/2026-report",
      "/users/jane%40example.com",
      "/2fa/setup",
      "/npm/react@18.2.0/index",
      "/trpc/user.getOAuth2Providers",
      "/api/getUserNotificationSettings",
      "/graphql/Dashboard_getUserSettings",
      "/api/getOAuth2Providers",
      "/blackfriday2026",
      "/blog/top-10-ways-to-ship-in-2026",
    ];
    for (const path of paths) await fetch(site + path);

    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const read = () =>
      fetch(`${mgmt}/analytics/geo?domain=127.0.0.1&day=${day}`)
        .then((res) => res.json() as Promise<{ paths: Record<string, number> }>)
        .then((rollup) => rollup.paths);
    // The log phase runs after the client has its answer.
    await expect.poll(read).toEqual({
      "/orders/:id/items/:id": 1,
      "/orders/:id.html": 1,
      "/runs/:id": 5,
      "/api/collections/notes/records/:id": 1,
      "/invite/:id": 3,
      "/customers/:id": 2,
      "/2026-report": 1,
      "/users/:id": 1,
      "/2fa/setup": 1,
      "/npm/react@18.2.0/index": 1,
      "/trpc/user.getOAuth2Providers": 1,
      "/api/getUserNotificationSettings": 1,
      "/graphql/Dashboard_getUserSettings": 1,
      "/api/getOAuth2Providers": 1,
      "/blackfriday2026": 1,
      "/blog/top-10-ways-to-ship-in-2026": 1,
    });
  });

  it("lists requests the app answered late, and nothing that merely stayed open", async () => {
    const get = (path: string, method = "GET") =>
      fetch(site + path, { method }).then((res) => res.text());
    await Promise.all([
      get("/fast"),
      get("/static"),
      get("/stream"),
      get("/slow/48219/keep?token=secret", "POST"),
      get("/slow/7/keep", "POST"),
      get("/hangs"),
      get("/retried"),
    ]);

    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const minute = Math.floor(Date.now() / 60_000);
    type Rollup = { slow_routes?: { project_id: string; routes: Record<string, { count: number; max_ms: number }> } };
    const read = async () => {
      const res = await fetch(`${mgmt}/analytics/geo?domain=127.0.0.1&day=${day}`);
      return ((await res.json()) as Rollup).slow_routes?.routes ?? {};
    };
    // The log phase runs after the client has its answer.
    await expect
      .poll(async () => Object.keys(await read()).sort())
      .toEqual(["GET /hangs", "GET /retried", "POST /slow/:id/keep"]);

    const routes = await read();
    expect(routes["POST /slow/:id/keep"]).toMatchObject({ count: 2 });
    expect(routes["POST /slow/:id/keep"]!.max_ms).toBeGreaterThanOrEqual(1200);
    expect(routes["POST /slow/:id/keep"]!.max_ms).toBeLessThan(2000);
    // No header ever came, so the 2 s until the edge gave up counts.
    expect(routes["GET /hangs"]!.max_ms).toBeGreaterThanOrEqual(2000);
    // 1.1 s for the attempt that failed plus 1.2 s for the one that answered.
    expect(routes["GET /retried"]!.max_ms).toBeGreaterThanOrEqual(2300);

    // The scraper reads the same numbers through its own endpoint.
    const collected = await fetch(`${mgmt}/analytics/collect`, {
      method: "POST",
      body: JSON.stringify({
        day,
        domains: [{ domain: "127.0.0.1", from: minute - 1, to: minute }],
      }),
    }).then((res) => res.json() as Promise<{ domains: Record<string, { rollup: Rollup }> }>);
    expect(collected.domains["127.0.0.1"]!.rollup.slow_routes).toEqual({ project_id: "prj_first", routes });
    try {
      await configure();
      await get("/slow/disabled");
      expect(await read()).toEqual({});
      await configure("prj_second");
      expect(await read()).toEqual({});
    } finally {
      await configure("prj_first");
    }
    expect(await read()).toEqual(routes);
  });
});
