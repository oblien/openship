import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { edgeReplacementCommand } from "../system/proxy/replace-edge-container";
import { bindEdgeVhost, EDGE_LISTENER_FILE, parseEdgeListeners, readEdgeListeners } from "./edge-listeners";
import { edgeListenerBinding } from "../system/proxy/edge-container-command";
import { edgeChallengeVhostConf } from "./openresty-lua";

const binding = "127.0.0.1:8080 127.0.0.1:8443";
const listeners = parseEdgeListeners(binding);

const invalid = [
  "", "localhost:80 127.0.0.1:443", "127.0.0.1:0 127.0.0.1:443",
  "127.0.0.1:80 127.0.0.1:80", "127.0.0.1:9145 127.0.0.1:443",
  "127.0.0.1:49180 127.0.0.1:443", "127.0.0.1:80 127.0.0.1:65536",
  binding + "; exit 0", binding + "\nlisten 80;", binding + "\n\n",
  "01.0.0.1:80 127.0.0.1:443", "256.0.0.1:80 127.0.0.1:443",
  "127.0.0.1:8080 127.0.0.2:8080",
];
it.each(invalid)("rejects malformed or reserved endpoints %j", input => {
  expect(() => parseEdgeListeners(input)).toThrow("IPv4");
});

it("allows the first Compose replacement only after a matching startup record", async () => {
  const labels = { "com.docker.compose.service": "edge" };
  const active = await readEdgeListeners({ exec: async () => "active " + binding });
  expect(edgeListenerBinding(active, labels)).toBe(binding);
  expect(() => edgeListenerBinding(listeners, labels)).toThrow("changed");
  expect(() => edgeListenerBinding(active, {})).toThrow("changed");
  expect(() => edgeListenerBinding(active, { ...labels, "io.openship.edge.listeners": "different" })).toThrow("changed");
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
    const root = mkdtempSync(join(tmpdir(), "edge-conf-"));
    temp.push(root);
    const dir = join(root, "conf");
    mkdirSync(dir);
    mkdirSync(join(root, "logs"));
    mkdirSync(join(dir, "sites-enabled"));
    const file = join(dir, "sites-enabled", EDGE_LISTENER_FILE);
    writeFileSync(file, binding + "\n");
    for (const name of ["nginx.conf", "real-ip-default.inc"]) writeFileSync(join(dir, name), source(name));
    writeFileSync(join(dir, "openresty"), `#!/bin/sh
if [ "$1" != -t ]; then
    [ ! -f fail-bind ] || exit 1
    echo $$ > ../logs/nginx.pid
    for i in $(seq 1 50); do
        [ ! -e sites-enabled/${EDGE_LISTENER_FILE} ] || [ -f sites-enabled/${EDGE_LISTENER_FILE}.active ] && break
        sleep 0.05
    done
fi
echo started
`, { mode: 0o700 });
    const input = source("entrypoint.sh").replace("conf=/usr/local/openresty/nginx/conf", 'conf="$PWD"');
    const run = (...args: string[]) => spawnSync("sh", ["-s", "--", ...args], {
      cwd: dir, input, encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin", OPENSHIP_EDGE_LISTENERS_FROM_FILE: "1" },
    });
    return { dir, file, run };
  }

  it("lets Compose retry a failed first bind without pinning the bad setting", () => {
    const { dir, file, run } = fixture();
    const boot = () => run("openresty", "-g", "daemon off;");
    writeFileSync(join(dir, "fail-bind"), "");
    writeFileSync(join(dir, "../logs/nginx.pid"), "1\n");
    expect(boot().status).not.toBe(0);
    expect(() => readFileSync(file + ".active")).toThrow();
    rmSync(join(dir, "fail-bind"));
    const corrected = "127.0.0.1:9090 127.0.0.1:9443\n";
    writeFileSync(file, corrected);
    expect(boot().stdout).toContain("started");
    expect(readFileSync(file + ".active", "utf8")).toBe(corrected);
    writeFileSync(file, binding + "\n");
    expect(boot().status).not.toBe(0);
    rmSync(file);
    expect(boot().status).not.toBe(0);
  });

  it.each(invalid)("refuses invalid Compose settings %j before startup", value => {
    const { file, run } = fixture();
    writeFileSync(file, value);
    expect(run("openresty", "-g", "daemon off;").status).not.toBe(0);
    expect(() => readFileSync(file + ".active")).toThrow();
  });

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
