import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPOSE_DIR, COMPOSE_ENV_FILE, COMPOSE_FILE, BUILD_FILE, fromOurComposeFile } from "./compose-env";
import { info } from "./output";

export const RELEASE_SERVICES = ["api", "dashboard", "edge"] as const;
type Service = (typeof RELEASE_SERVICES)[number];
const checkpoint = join(COMPOSE_DIR, ".update-recovery.json");
const lock = join(COMPOSE_DIR, ".update.pid");
const override = join(COMPOSE_DIR, ".update-images.json");

interface Container {
  id: string;
  name: string;
  service: Service;
  image: string;
  ref: string;
  state: string;
  started: string;
  replacement: string;
}
interface Snapshot {
  project: string;
  env: string;
  compose: string;
  build?: string;
  images: Partial<Record<Service, string>>;
  replacing: boolean;
}

function atomicWrite(path: string, data: string) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function docker(...args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) throw new Error(`Cannot ${args[0]} the control plane containers. Check Docker and retry.`);
  return result.stdout.trim();
}

// Inspect only the necessary fields. Never serialize a container's environment.
function inventory(project: string) {
  const ids = docker("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project);
  if (!ids) return { rows: [], storageRunning: false };
  const storage = new Set<string>();
  const format = [
    "{{.Id}}", "{{.Name}}", '{{index .Config.Labels "com.docker.compose.service"}}',
    "{{.Image}}", "{{.Config.Image}}", "{{.State.Status}}", "{{.State.StartedAt}}",
    '{{index .Config.Labels "com.docker.compose.replace"}}',
    '{{index .Config.Labels "com.docker.compose.project.config_files"}}',
  ].join("\t");
  const rows: Container[] = [];
  for (const line of docker("inspect", "--type", "container", "--format", format, ...ids.split(/\s+/)).split("\n")) {
    const [id, path, service, image, ref, state, started, replacement, configFiles] = line.split("\t");
    const role = RELEASE_SERVICES.find((s) => s === service);
    if (!configFiles || !fromOurComposeFile({ configFiles })) continue;
    if (state === "running" && (service === "postgres" || service === "redis")) storage.add(service);
    if (!role) continue;
    if (!/^[0-9a-f]{64}$/.test(id) || !/^sha256:[0-9a-f]{64}$/.test(image))
      throw new Error("Could not identify the installed control plane images.");
    rows.push({ id, name: path.replace(/^\//, ""), service: role, image, ref, state, started, replacement });
  }
  return { rows, storageRunning: storage.size === 2 };
}

// Compose creates <old-id>_<name> before stopping <name>. A retry can
// replace that temporary container again, giving it a different ID prefix.
function planRecovery(rows: Container[]) {
  const originals: Container[] = [];
  const leftovers: Container[] = [];
  for (const service of RELEASE_SERVICES) {
    const matches = rows.filter((row) => row.service === service);
    if (!matches.length) continue;
    if (matches.length === 1) {
      originals.push(matches[0]);
      continue;
    }
    const temporary = matches.find((row) => row.state === "created" &&
      row.started.startsWith("0001-01-01T00:00:00") && /^[a-f0-9]{12}_/.test(row.name));
    const original = matches.find((row) => row.name === temporary?.name.slice(13));
    if (matches.length !== 2 || !original || !temporary ||
        !["running", "exited"].includes(original.state) ||
        !(temporary.name.startsWith(original.id.slice(0, 12) + "_") || temporary.replacement === service + "-1")) {
      throw new Error(`Ambiguous ${service} containers. Inspect \`docker compose ps -a\` before updating.`);
    }
    originals.push(original);
    leftovers.push(temporary);
  }
  return { originals, leftovers };
}

async function waitForOriginal(original: Container) {
  const deadline = Date.now() + 180_000;
  do {
    const state = docker("inspect", "--format",
      "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", original.id);
    if (state === "healthy" || state === "running") return;
    if (state !== "starting") break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  } while (Date.now() < deadline);
  throw new Error(`Original ${original.service} did not become ready. Check its logs before retrying recovery.`);
}

async function prepare(project: string, restoring = false) {
  const { rows, storageRunning } = inventory(project);
  const { originals, leftovers } = planRecovery(rows);
  for (const container of leftovers) {
    // No force, no volume deletion. A container that started meanwhile is protected.
    const original = originals.find((row) => row.service === container.service)!;
    if (!restoring) {
      if (original.state === "exited") docker("start", original.id);
      await waitForOriginal(original);
    }
    docker("rm", container.id);
    info(`Recovered an interrupted ${container.service} replacement.`);
  }
  if (!restoring && leftovers.length) {
    const before = readFileSync(COMPOSE_ENV_FILE, "utf8");
    const repaired = runningVersion(before, originals);
    if (before !== repaired) atomicWrite(COMPOSE_ENV_FILE, repaired);
  }
  return { originals, storageRunning, recovered: leftovers.length > 0 };
}

function runningVersion(env: string, originals: Container[]): string {
  // Older updaters wrote the target version before cutover. Recover the
  // running release's tag only when all three standard images agree.
  const tags = originals.map((row) => row.ref.split("/").pop()?.match(
    new RegExp("^openship-" + row.service + ":([a-zA-Z0-9_.-]+)$"),
  )?.[1]);
  if (tags.length === RELEASE_SERVICES.length && tags[0] && tags.every((tag) => tag === tags[0]))
    return env.replace(/^OPENSHIP_VERSION=.*$/m, "OPENSHIP_VERSION=" + tags[0]);
  return env;
}

function capture(project: string, originals: Container[]): Snapshot {
  return {
    project,
    env: readFileSync(COMPOSE_ENV_FILE, "utf8"),
    compose: readFileSync(COMPOSE_FILE, "utf8"),
    build: existsSync(BUILD_FILE) ? readFileSync(BUILD_FILE, "utf8") : undefined,
    images: Object.fromEntries(originals.map((row) => [row.service, row.image])),
    replacing: false,
  };
}

export type Rollback = (file: string, build: boolean, services: Service[]) => boolean;

async function restore(snapshot: Snapshot, rollback: Rollback) {
  if (!existsSync(COMPOSE_ENV_FILE) || snapshot.env !== readFileSync(COMPOSE_ENV_FILE, "utf8"))
    atomicWrite(COMPOSE_ENV_FILE, snapshot.env);
  if (!existsSync(COMPOSE_FILE) || snapshot.compose !== readFileSync(COMPOSE_FILE, "utf8"))
    atomicWrite(COMPOSE_FILE, snapshot.compose);
  if (snapshot.build !== undefined) atomicWrite(BUILD_FILE, snapshot.build);
  else if (existsSync(BUILD_FILE)) rmSync(BUILD_FILE);
  if (snapshot.replacing) {
    await prepare(snapshot.project, true);
    const services = RELEASE_SERVICES.filter((service) => snapshot.images[service]);
    const pinned = Object.fromEntries(services.map((service) => [service, { image: snapshot.images[service] }]));
    atomicWrite(override, JSON.stringify({ services: pinned }));
    try {
      if (!rollback(override, snapshot.build !== undefined, services))
        throw new Error("Previous services could not be restored. The recovery checkpoint was retained. Check Docker and run `openship update --recover`.");
    } finally {
      rmSync(override, { force: true });
    }
    info("Restored the previous control plane images and configuration.");
  }
  rmSync(checkpoint);
}

function acquireLock() {
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid update lock. Check " + lock);
    try {
      process.kill(pid, 0);
      throw new Error("An OpenShip update is already running.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      rmSync(lock);
    }
  }
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
}

function readCheckpoint(project: string): Snapshot {
  let pending: Snapshot;
  try {
    pending = JSON.parse(readFileSync(checkpoint, "utf8"));
  } catch {
    // JSON parse errors can include text from the private environment.
    throw new Error("Cannot read the update checkpoint. Inspect " + checkpoint);
  }
  if (pending?.project !== project || typeof pending.env !== "string" ||
      typeof pending.compose !== "string" || typeof pending.replacing !== "boolean" ||
      (pending.build !== undefined && typeof pending.build !== "string") ||
      !pending.images || !Object.keys(pending.images).length ||
      !Object.entries(pending.images).every(([key, id]) =>
        RELEASE_SERVICES.some((service) => service === key) && typeof id === "string" && /^sha256:[0-9a-f]{64}$/.test(id))) {
    throw new Error("Invalid or mismatched update checkpoint. Inspect " + checkpoint);
  }
  return pending;
}

async function withLock<T>(fn: () => T | Promise<T>): Promise<T> {
  acquireLock();
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

async function recoverPending(project: string, rollback: Rollback) {
  if (!existsSync(checkpoint)) return false;
  await restore(readCheckpoint(project), rollback);
  return true;
}

export function recoverInterruptedUpdate(project: string, rollback: Rollback) {
  return withLock(async () => (await recoverPending(project, rollback)) || (await prepare(project)).recovered);
}

/** Keep the previous configuration until the readiness gate has passed.
 * A host crash leaves a private checkpoint for the next update to recover. */
export async function withUpdateRecovery<T extends { ok: boolean }>(
  project: string,
  apply: (beforeReplace: () => boolean) => Promise<T>,
  rollback: Rollback,
): Promise<T> {
  return withLock(async () => {
    await recoverPending(project, rollback);
    const { originals, storageRunning } = await prepare(project);
    if (!originals.length) return await apply(() => storageRunning);
    const snapshot = capture(project, originals);
    atomicWrite(checkpoint, JSON.stringify(snapshot));
    let ready = false;
    try {
      const result = await apply(() => {
        atomicWrite(checkpoint, JSON.stringify({ ...snapshot, replacing: true }));
        snapshot.replacing = true;
        return storageRunning;
      });
      ready = result.ok;
      return result;
    } finally {
      if (ready) rmSync(checkpoint);
      else await restore(snapshot, rollback);
    }
  });
}
