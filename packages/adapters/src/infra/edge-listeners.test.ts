import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { edgeReplacementCommand } from "../system/proxy/replace-edge-container";
import { bindEdgeVhost, EDGE_LISTENER_FILE, parseEdgeListeners } from "./edge-listeners";
import { edgeChallengeVhostConf } from "./openresty-lua";

const binding = "127.0.0.1:8080 127.0.0.1:8443";
const listeners = parseEdgeListeners(binding);

it.each([
  "", "localhost:80 127.0.0.1:443", "127.0.0.1:0 127.0.0.1:443",
  "127.0.0.1:80 127.0.0.1:80", "127.0.0.1:9145 127.0.0.1:443",
  "127.0.0.1:49180 127.0.0.1:443", "127.0.0.1:80 127.0.0.1:65536",
  binding + "; exit 0", binding + "\nlisten 80;", binding + "\n\n",
])("rejects malformed or reserved endpoints %j", input => {
  expect(() => parseEdgeListeners(input)).toThrow("IPv4");
});

it.each([
  { previous: undefined, next: listeners },
  { previous: binding, next: undefined },
  { previous: binding, next: parseEdgeListeners("127.0.0.1:9090 127.0.0.1:9443") },
])("keeps the original listeners during a staged image replacement (%o)", ({ previous, next }) => {
  const labels: Record<string, string> = {};
  if (previous) labels["io.openship.edge.listeners"] = previous;
  expect(() => edgeReplacementCommand({
    container: "test-edge", image: "edge:test", predecessor: { id: "a".repeat(64), labels },
    listeners: next, mounts: [],
  })).toThrow("listener settings changed");
});

it("includes the same bindings in the staged container, preflight, health check and challenge", () => {
  const command = edgeReplacementCommand({
    container: "test-edge", image: "edge:test", predecessor: { id: "a".repeat(64), labels: { "io.openship.edge.listeners": binding } },
    listeners, mounts: [],
  });
  expect(command.match(/openship-bind /g)).toHaveLength(2);
  expect(command).toContain("0100007F:20FB");
  expect(command).not.toContain("http://127.0.0.1:80/");
  const challenge = bindEdgeVhost(edgeChallengeVhostConf("demo.example.org"));
  expect(challenge).toContain("include openship-bind/http.inc;");
  expect(challenge).not.toMatch(/listen 80|openship-ipv6/);
  expect(() => bindEdgeVhost("    listen 443 ssl;")).toThrow();
});

describe.skipIf(process.platform === "win32")("edge entrypoint", () => {
  const edge = fileURLToPath(new URL("../../../../apps/edge/", import.meta.url));
  const source = (file: string) => readFileSync(join(edge, file), "utf8");
  const temp: string[] = [];
  afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "edge-conf-"));
    temp.push(dir);
    mkdirSync(join(dir, "sites-enabled"));
    const file = join(dir, "sites-enabled", EDGE_LISTENER_FILE);
    writeFileSync(file, binding + "\n");
    for (const name of ["nginx.conf", "real-ip-default.inc"]) writeFileSync(join(dir, name), source(name));
    writeFileSync(join(dir, "openresty"), "#!/bin/sh\necho started\n", { mode: 0o700 });
    const input = source("entrypoint.sh").replace("conf=/usr/local/openresty/nginx/conf", 'conf="$PWD"');
    const run = (...args: string[]) => spawnSync("sh", ["-s", "--", ...args], {
      cwd: dir, input, encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin" },
    });
    return { dir, file, run };
  }

  it("keeps both catch-alls private through preflight, startup, and restart", () => {
    const { dir, file, run } = fixture();
    expect(run("openship-bind", binding, "-t").stdout).toContain("started");
    expect(() => readFileSync(file + ".active")).toThrow();
    for (let boot = 0; boot < 2; boot++) {
      expect(run("openship-bind", binding).stdout).toContain("started");
      const conf = readFileSync(join(dir, "nginx.conf"), "utf8");
      expect(conf).toContain("listen 127.0.0.1:8080 default_server;");
      expect(conf).toContain("listen 127.0.0.1:8443 ssl default_server;");
      expect(conf).toContain("listen 127.0.0.1:9145;");
      expect(conf).not.toMatch(/listen (80|443) |openship-ipv6\//);
      expect(readFileSync(join(dir, "openship-bind/https.inc"), "utf8")).toBe("listen 127.0.0.1:8443 ssl;\n");
    }
    rmSync(file);
    expect(run("openresty").status).not.toBe(0);
    expect(run("openship-bind", binding).status).not.toBe(0);
  });

  it("refuses an unconverted public site or a different host setting", () => {
    const { dir, run } = fixture();
    expect(run("openship-bind", "0.0.0.0:8080 0.0.0.0:8443").status).not.toBe(0);
    writeFileSync(join(dir, "sites-enabled/prior.conf"), "    listen 80;\n");
    expect(run("openship-bind", binding).status).not.toBe(0);
  });
});
