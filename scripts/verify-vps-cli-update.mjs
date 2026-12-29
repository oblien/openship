/** Real CLI lifecycle against candidate image digests, on a disposable Linux daemon. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

if (process.env.OPENSHIP_TEST_ISOLATED_VPS !== "1" || process.platform !== "linux")
  throw new Error("Set OPENSHIP_TEST_ISOLATED_VPS=1 only on a disposable Linux VPS/CI runner.");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = process.env.OPENSHIP_E2E_CLI_ENTRY ?? join(repo, "apps/cli/dist/index.js");
const payload = process.env.OPENSHIP_E2E_CLI_PAYLOAD;
// A private mirror tag avoids depending on publication or a version bump during
// manual candidate builds. The running image IDs must match the supplied digests.
const version = payload
  ? JSON.parse(readFileSync(join(repo, "apps/cli/package.json"), "utf8")).version
  : "candidate";
const from = process.env.OPENSHIP_E2E_OLD_VERSION ?? "previous";
const baseline = from === "previous"
  ? run("git", ["tag", "--merged", "HEAD", "--sort=-version:refname"], { cwd: repo })
    .split("\n").find(tag => /^v\d+\.\d+\.\d+$/.test(tag) && tag !== `v${version}`)?.slice(1)
  : from;
assert(baseline && /^\d+\.\d+\.\d+$/.test(baseline) && baseline !== version,
  "Supply a distinct published baseline release");
const images = Object.fromEntries(["api", "dashboard", "edge"].map(component => {
  const ref = process.env[`OPENSHIP_E2E_NEW_${component.toUpperCase()}_IMAGE`];
  assert(ref, `Missing candidate ${component} image`);
  return [component, ref];
}));
const root = mkdtempSync(join(tmpdir(), "openship-vps-cli-e2e-"));
const id = `openship-vps-cli-e2e-${process.pid}`;
const registryName = `${id}-registry`;
const releaseName = `${id}-release`;
const caPath = `/usr/local/share/ca-certificates/${id}.crt`;
const homes = [join(root, "upgrade"), join(root, "fresh")];
const admin = { name: "CLI upgrade test", email: "vps-cli-e2e@example.test", password: "CLI-Upgrade-Test-Only!" };
const secretKeys = ["POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "INTERNAL_TOKEN"];
let registryCertDir;
let registryStarted = false;
let releaseStarted = false;
let originalHosts;
let cert;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8", timeout: 600_000, maxBuffer: 8 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 5).join(" ")} failed: ${result.error?.message ?? ""}\n${(result.stderr ?? "").slice(-5000)}\n${(result.stdout ?? "").slice(-5000)}`);
  return result.stdout.trim();
}
const privileged = (command, args) => process.getuid() === 0 ? run(command, args) : run("sudo", ["-n", command, ...args]);
const docker = (...args) => run("docker", args);
function compose(home, ...args) {
  return docker("compose", "-f", join(home, "compose/docker-compose.yml"), "--env-file", join(home, "compose/.env"), ...args);
}
function envFile(home) {
  return Object.fromEntries(readFileSync(join(home, "compose/.env"), "utf8").split("\n").filter(line => /^[A-Z_]+=/.test(line)).map(line => {
    const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)];
  }));
}
function invoke(entry, home, args) {
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
    OPENSHIP_HOME: home,
    // Explicit candidate selection, including manual prerelease image workflows.
    ...(payload ? { NODE_EXTRA_CA_CERTS: cert } : { OPENSHIP_VERSION: version }),
  };
  if (args[0] === "up" && args.includes("--admin-email")) env.OPENSHIP_ADMIN_PASSWORD = admin.password;
  else delete env.OPENSHIP_ADMIN_PASSWORD;
  if (payload) delete env.OPENSHIP_VERSION;
  return run(entry.endsWith(".js") ? process.execPath : entry,
    [...(entry.endsWith(".js") ? [entry] : []), ...args], { env });
}
const dashboard = "http://127.0.0.1:14811";
const proxyApi = `${dashboard}/api/proxy/api`;
// --yes provisions the admin. Repeating it on a cold start resets the password
// and intentionally revokes the very session that this test must verify.
const upArgs = imageVersion => ["up", "--compose", "--no-host-control", "--image-version", imageVersion,
  "--port", "14810", "--dashboard-port", "14811", "--public-url", dashboard];
const firstBootArgs = imageVersion => [...upArgs(imageVersion), "--yes",
  "--domain-kind", "none", "--admin-name", admin.name, "--admin-email", admin.email];
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve)); return port;
}
async function ready(home) {
  const deadline = Date.now() + 240_000;
  let last;
  while (Date.now() < deadline) {
    try {
      const login = await fetch(`${dashboard}/login`, { signal: AbortSignal.timeout(3000) });
      const proxy = await fetch(`${proxyApi}/health`, { signal: AbortSignal.timeout(3000) });
      const html = await login.text();
      const health = await proxy.text();
      if (login.status === 200 && /<html/i.test(html) && !/<title>[^<]*(?:502|504|Bad Gateway)/i.test(html)
        && proxy.ok && JSON.parse(health).status === "ok") return html;
      last = `login=${login.status}, proxy=${proxy.status}`;
    } catch (error) { last = error.message; }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`CLI stack not ready: ${last}\n${compose(home, "logs", "--tail", "60", "api")}`);
}
function state(home, service) {
  return JSON.parse(docker("inspect", compose(home, "ps", "-q", service)))[0];
}
function nativeImageId(ref) {
  const image = JSON.parse(docker("image", "inspect", ref))[0];
  // Docker's containerd store can return an OCI index ID for a multi-arch tag,
  // while the container records the selected native manifest ID.
  return /index|manifest\.list/.test(image.Descriptor?.mediaType ?? "")
    ? docker("image", "inspect", "--platform", `${image.Os}/${image.Architecture}`, "--format", "{{.Id}}", ref)
    : image.Id;
}
async function login(api) {
  const response = await fetch(`${api}/auth/sign-in/email`, {
    method: "POST", headers: { "content-type": "application/json", origin: dashboard },
    body: JSON.stringify({ email: admin.email, password: admin.password }), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `Existing admin must be able to sign in via ${api}`);
  const body = await response.json();
  assert.equal(body.user?.email, admin.email, "Login must authenticate the retained account");
  assert(body.token, "Login must establish a session");
  return response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
}

async function checkSession(cookie, label) {
  assert(cookie, `${label} must have a dashboard session cookie`);
  // Bypass Better Auth's cookie cache so a stale signed cookie cannot hide a lost DB session.
  const get = path => fetch(`${proxyApi}/${path}`, {
    headers: { cookie }, redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  const session = await get("auth/get-session?disableCookieCache=true");
  assert.equal(session.status, 200, `${label} session lookup`);
  assert.equal((await session.json())?.user?.email, admin.email, `${label} must still identify the admin`);
  const projects = await get("projects");
  assert.equal(projects.status, 200, `${label} must load the authenticated project list`);
  assert(Array.isArray((await projects.json()).data), `${label} must receive project data`);
}

async function verifyAccess(home, savedCookie) {
  const html = await ready(home);
  if (savedCookie !== undefined) {
    // A successful /login can also be the API-unavailable or desktop redirect page.
    assert(html.includes('id="login-email"') && html.includes('id="login-password"'),
      "The updated dashboard must render the local sign-in form");
    await checkSession(savedCookie, "Pre-update session");
  }
  await login("http://127.0.0.1:14810/api");
  const freshCookie = await login(proxyApi);
  await checkSession(freshCookie, "Fresh dashboard sign-in");
  return freshCookie;
}

// Only the skipped-release case needs fault injection. The other runners
// exercise a normal first update through the same verified payload.
async function verifyFailedCutover(entry, home, cookie, baselineImages) {
  const dir = join(home, "compose");
  const override = join(dir, "docker-compose.override.yml");
  const env = readFileSync(join(dir, ".env"));
  const original = state(home, "api");
  // Recreate the exact pair left behind by older interrupted Compose runs.
  const temp = docker("create", "--name", original.Id.slice(0, 12) + "_" + original.Name.slice(1),
    ...["project", "service", "project.config_files"].flatMap(label => {
      const key = "com.docker.compose." + label;
      return ["--label", key + "=" + original.Config.Labels[key]];
    }), original.Image);
  // The operator override survives rollback. Only the candidate will fail.
  writeFileSync(override, JSON.stringify({ services: { api: { healthcheck: {
    test: ["CMD", "node", "-e", `process.exit(process.env.OPENSHIP_VERSION === "${version}" ? 1 : 0)`],
    interval: "1s", timeout: "2s", retries: 2, start_period: "1s",
  } } } }), { flag: "wx" });
  try {
    assert.throws(() => invoke(entry, home, ["update"]), /Restored the previous control plane/);
    assert.equal(docker("ps", "-aq", "--filter", "id=" + temp), "");
    assert(readFileSync(join(dir, ".env")).equals(env), "Rollback changed the original environment");
    for (const [service, image] of Object.entries(baselineImages))
      assert.equal(state(home, service).Image, image, service + " did not roll back");
    await verifyAccess(home, cookie);
  } finally {
    rmSync(override, { force: true });
  }
}

// Start the CLI in a new foreground process group on this disposable runner.
// Losing that entire group during Compose replacement must leave the worker alive.
async function verifyDisconnectedUpdate(entry, home) {
  const dir = join(home, "compose");
  const marker = join(dir, ".update-recovery.json");
  const env = { ...process.env, OPENSHIP_HOME: home, NODE_EXTRA_CA_CERTS: cert,
    PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
  delete env.OPENSHIP_VERSION;
  const child = spawn(entry, ["update"], { env, detached: true, stdio: "ignore" });
  const deadline = Date.now() + 360_000;
  let disconnected = false;
  while (Date.now() < deadline) {
    if (disconnected) {
      if (!existsSync(join(dir, ".update.pid"))) {
        assert(!existsSync(marker), "Disconnected update left a recovery checkpoint");
        return;
      }
    } else {
      assert(child.pid && child.exitCode === null && child.signalCode === null, "Updater exited before cutover");
      if (existsSync(marker) && JSON.parse(readFileSync(marker, "utf8")).replacing) {
        process.kill(-child.pid, "SIGHUP");
        disconnected = true;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Timed out testing a disconnected update");
}

try {
  assert.equal(docker("ps", "-aq"), "", "This test requires an empty, disposable Docker daemon");
  if (payload) {
    assert(existsSync(resolve(payload)) && existsSync(`${resolve(payload)}.sha256`), "Missing packaged CLI or checksum");
    for (const path of ["/usr/local/bin/openship", join(homedir(), ".local/bin/openship")]) {
      let existing;
      try { existing = lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
      assert(!existing, `Refusing to replace an existing CLI at ${path}`);
    }
  }
  const port = await freePort();
  const mirror = `127.0.0.1:${port}`;
  registryCertDir = `/etc/docker/certs.d/${mirror}`;
  const certs = join(root, "certs"); mkdirSync(certs);
  cert = join(certs, "ca.crt");
  run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=OpenShip CLI E2E",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:github.com,DNS:api.github.com", "-addext", "basicConstraints=critical,CA:TRUE",
    "-keyout", join(certs, "key.pem"), "-out", join(certs, "ca.crt")]);
  privileged("mkdir", ["-p", registryCertDir]);
  privileged("install", ["-m", "644", join(certs, "ca.crt"), join(registryCertDir, "ca.crt")]);
  privileged("install", ["-m", "644", join(certs, "ca.crt"), caPath]);
  privileged("update-ca-certificates", []);
  docker("run", "-d", "--name", registryName, "-p", `127.0.0.1:${port}:5000`, "-v", `${certs}:/certs:ro`,
    "-e", "REGISTRY_HTTP_TLS_CERTIFICATE=/certs/ca.crt", "-e", "REGISTRY_HTTP_TLS_KEY=/certs/key.pem", "registry:2");
  registryStarted = true;
  run("curl", ["--fail", "--silent", "--show-error", "--retry", "10", "--retry-all-errors", "--retry-delay", "1", "--max-time", "5",
    "--cacert", join(certs, "ca.crt"), `https://${mirror}/v2/`]);
  const expected = {};
  for (const component of ["api", "dashboard", "edge"]) {
    for (const [tag, source] of [[baseline, `ghcr.io/oblien/openship-${component}:${baseline}`], [version, images[component]]]) {
      console.log(`Preparing ${component}:${tag}`);
      docker("pull", source);
      const target = `${mirror}/openship-${component}:${tag}`;
      docker("tag", source, target); docker("push", target);
      if (tag === version) expected[component] = nativeImageId(source);
    }
  }
  for (const [index, home] of homes.entries()) {
    mkdirSync(join(home, "compose"), { recursive: true });
    writeFileSync(join(home, "compose/.env"), `COMPOSE_PROJECT_NAME=${id}-${index}\nOPENSHIP_IMAGE_REGISTRY=${mirror}\n`, { mode: 0o600 });
  }
  const home = homes[0];
  let installed = cli;
  const install = target => {
    run("sh", [join(repo, "scripts/install.sh")], { env: { ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`, OPENSHIP_HOME: target,
      OPENSHIP_VERSION: target === home ? baseline : version,
    } });
    return join(target, "bin/openship");
  };
  if (payload) {
    // Use the released payload and real installer, without adding test URL
    // overrides to the production update command. The only changed DNS is in
    // this disposable Linux host; the candidate uses its normal GitHub URLs.
    const assets = {};
    for (const [tag, source] of [[baseline, null], [version, payload]]) {
      const name = `openship-cli-v${tag}.tar.gz`;
      const path = `/oblien/openship/releases/download/v${tag}/${name}`;
      const local = source ?? process.env.OPENSHIP_E2E_BASELINE_PAYLOAD;
      if (local) {
        copyFileSync(resolve(local), join(root, name)); copyFileSync(`${resolve(local)}.sha256`, join(root, `${name}.sha256`));
      } else {
        for (const suffix of ["", ".sha256"])
          run("curl", ["-fSL", "--connect-timeout", "15", "--max-time", "180", "--retry", "3",
            `https://github.com${path}${suffix}`, "-o", join(root, name + suffix)]);
      }
      for (const suffix of ["", ".sha256"]) assets[path + suffix] = name + suffix;
    }
    writeFileSync(join(root, "release-origin.json"), JSON.stringify({ version, assets }));
    writeFileSync(join(root, "release-state.json"), "{}");
    docker("run", "-d", "--name", releaseName, "-v", `${root}:/fixture:ro`,
      "-v", `${join(repo, "scripts/fixtures/cli-release-server.mjs")}:/server.mjs:ro`, "node:22-alpine", "node", "/server.mjs");
    releaseStarted = true;
    const address = docker("inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", releaseName);
    originalHosts = readFileSync("/etc/hosts");
    writeFileSync(join(root, "hosts"), `${originalHosts}\n${address} github.com api.github.com\n`);
    privileged("cp", [join(root, "hosts"), "/etc/hosts"]);
    run("curl", ["--fail", "--silent", "--retry", "10", "--retry-all-errors", "--retry-delay", "1", "--max-time", "5",
      "--cacert", cert, "https://api.github.com/repos/oblien/openship/releases/latest"]);
    console.log(`Installing the published ${baseline} CLI through scripts/install.sh`);
    installed = install(home);
    assert.equal(invoke(installed, home, ["--version"]), baseline);
  }
  console.log(`Starting the ${baseline} stack`);
  invoke(installed, home, firstBootArgs(baseline));
  const savedCookie = await verifyAccess(home);
  const before = envFile(home);
  const storage = ["postgres", "redis"].map(service => state(home, service).Id);
  compose(home, "exec", "-T", "redis", "redis-cli", "SET", "cli-upgrade-check", "preserved");
  if (payload) {
    console.log("Verifying checksum rejection leaves the CLI, stack and configuration intact");
    const config = readFileSync(join(home, "compose/.env"), "utf8");
    const active = state(home, "api").Id;
    writeFileSync(join(root, "release-state.json"), JSON.stringify({ badChecksum: true }));
    assert.throws(() => invoke(installed, home, ["--json", "update"]), /checksum mismatch/);
    assert.equal(invoke(installed, home, ["--version"]), baseline);
    assert.equal(state(home, "api").Id, active);
    assert.equal(readFileSync(join(home, "compose/.env"), "utf8"), config);
    writeFileSync(join(root, "release-state.json"), "{}");
  }
  console.log(payload ? "Running plain openship update through the installed launcher" : "Running candidate CLI update reconciliation");
  if (payload && from === "2.0.0") {
    console.log("Testing interrupted replacement cleanup, failed readiness, rollback and loss of terminal");
    const baselineImages = Object.fromEntries(Object.keys(images).map(service => [service, state(home, service).Image]));
    await verifyFailedCutover(installed, home, savedCookie, baselineImages);
    await verifyDisconnectedUpdate(installed, home);
  } else {
    invoke(installed, home, payload ? ["update"] : ["--json", "update", "--apply-only"]);
  }
  if (payload) {
    assert.equal(invoke(installed, home, ["--version"]), version);
    assert.equal(JSON.parse(readFileSync(join(home, "cli-install.json"), "utf8")).tag, `v${version}`);
    assert.equal(readlinkSync(join(home, "cli/current")), `v${version}`);
    const binding = readFileSync(join(home, "cli/current/.runtime"), "utf8").trim();
    const runtime = binding === "system" ? process.execPath : join(home, "runtime", binding, "bin/node");
    run(runtime, ["-e", "const c = require('node:crypto'); if (!c.encapsulate || !c.decapsulate) process.exit(1)"]);
  }
  await verifyAccess(home, savedCookie);
  const after = envFile(home);
  for (const key of secretKeys) {
    const hash = value => createHash("sha256").update(value ?? "").digest("hex");
    assert(before[key], `${key} was not initialized`);
    assert.equal(hash(after[key]), hash(before[key]), `${key} changed on update`);
  }
  for (const key of ["API_PORT", "DASHBOARD_PORT", "OPENSHIP_PUBLIC_URL", "OPENSHIP_HOST_CONTROL"])
    assert.equal(after[key], before[key], `${key} changed on update`);
  assert.equal(after.OPENSHIP_VERSION, version);
  assert.equal(compose(home, "exec", "-T", "redis", "redis-cli", "GET", "cli-upgrade-check"), "preserved");
  for (const [index, service] of ["postgres", "redis"].entries()) assert.equal(state(home, service).Id, storage[index]);
  for (const service of ["api", "dashboard", "edge"]) {
    const current = state(home, service);
    assert.equal(current.Image, expected[service], `${service} is not the candidate image`);
    assert.equal(current.RestartCount, 0, `${service} restarted during update`);
    assert.equal(current.State.Running, true);
  }
  if (payload) {
    console.log("Retrying plain update after the current-version API was stopped");
    compose(home, "stop", "api");
    invoke(installed, home, ["--json", "update"]);
    await verifyAccess(home, savedCookie);
  }
  console.log("Checking cold restart and retained login");
  invoke(installed, home, ["stop"]);
  invoke(installed, home, upArgs(version));
  await verifyAccess(home, savedCookie);
  compose(home, "down", "-v", "--remove-orphans");
  console.log("Checking fresh candidate install");
  const fresh = payload ? install(homes[1]) : cli;
  invoke(fresh, homes[1], firstBootArgs(version));
  await verifyAccess(homes[1]);
  console.log(`PASS: ${payload ? "installed CLI download, checksum verification, re-exec, retry recovery" : "CLI reconciliation"}, cold restart, fresh install, sign-in and retained dashboard access, exact images and retained state`);
} catch (error) {
  for (const home of homes) {
    try { console.error(compose(home, "ps", "-a")); console.error(compose(home, "logs", "--tail", "60", "api")); } catch {}
  }
  throw error;
} finally {
  for (const home of homes) { try { compose(home, "down", "-v", "--remove-orphans"); } catch {} }
  if (registryStarted) { try { docker("rm", "-fv", registryName); } catch {} }
  if (originalHosts) {
    writeFileSync(join(root, "hosts"), originalHosts);
    privileged("cp", [join(root, "hosts"), "/etc/hosts"]);
  }
  if (releaseStarted) { try { docker("rm", "-fv", releaseName); } catch {} }
  if (payload) for (const path of ["/usr/local/bin/openship", join(homedir(), ".local/bin/openship")]) {
    try {
      if (lstatSync(path).isSymbolicLink() && homes.some(home => readlinkSync(path) === join(home, "bin/openship"))) privileged("rm", ["-f", path]);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (registryCertDir) { try { privileged("rm", ["-rf", registryCertDir]); } catch {} }
  try { privileged("rm", ["-f", caPath]); privileged("update-ca-certificates", []); } catch {}
  rmSync(root, { recursive: true, force: true });
}
