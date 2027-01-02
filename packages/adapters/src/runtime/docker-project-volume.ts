import { createHash } from "node:crypto";
import type Dockerode from "dockerode";
import { AppError, formatVolumeMount, isHostPathSource, parseVolumeMount } from "@repo/core";
import { ensureScopedVolumeName } from "./volume-namespace";

/** Immutable project identity, independent of a reusable app/organization slug. */
export function projectVolumePrefix(projectId: string): string {
  return `openship-project-${createHash("sha256").update(projectId).digest("hex").slice(0, 32)}-`;
}

export async function inspectVolume(docker: Pick<Dockerode, "getVolume">, name: string) {
  try {
    return await docker.getVolume(name).inspect();
  } catch (error) {
    const status = error as { statusCode?: number; status?: number } | null;
    if (status?.statusCode === 404 || status?.status === 404) return null;
    throw error;
  }
}

/** Docker create is idempotent but does not replace an existing volume's labels.
 * Read ownership back after creation, including when another request raced us. */
export async function ensureProjectVolume(
  docker: Pick<Dockerode, "getVolume" | "createVolume">,
  name: string,
  projectId: string,
): Promise<boolean> {
  let volume = await inspectVolume(docker, name);
  if (!volume) {
    await docker.createVolume({ Name: name, Labels: { "openship.project": projectId } });
    volume = await docker.getVolume(name).inspect();
  }
  return volume.Labels?.["openship.project"] === projectId;
}

type VolumeInventory = Pick<Dockerode, "getVolume" | "listContainers">;

function ownershipConflict(): never {
  throw new AppError(
    "Cannot verify this volume belongs to the project. Check its owner or import the existing data before redeploying.",
    409,
    "PROJECT_VOLUME_CONFLICT",
  );
}

type VolumeDaemon = VolumeInventory & Pick<Dockerode, "createVolume">;

/** Look up an existing volume without creating it. A legacy name alone never
 * proves ownership. Include stopped workloads when checking mount history. */
async function verifiedHostVolumeExists(
  docker: VolumeInventory,
  name: string,
  projectId: string,
  use: "deployment" | "existing-mount",
): Promise<boolean> {
  const volume = await inspectVolume(docker, name);
  if (!volume) return false;
  const owner = volume.Labels?.["openship.project"];
  if (owner === projectId) return true;
  if (owner || name.startsWith(projectVolumePrefix(projectId))) ownershipConflict();

  const containers = await docker.listContainers({ all: true, filters: { volume: [name] } });
  const owners = new Set(containers
    .filter(c => c.Mounts?.some(m => m.Type === "volume" && m.Name === name))
    .map(c => c.Labels?.["openship.project"]));
  for (const id of owners) {
    if (id && id !== projectId) ownershipConflict();
  }
  // Imports can read external mounts without labels. Deploying or resolving
  // a project-scoped name requires positive, exclusive ownership evidence.
  if (use === "deployment" && (owners.size !== 1 || !owners.has(projectId))) ownershipConflict();
  return true;
}

/** Check concrete mounts too. Only a validated restore may create storage. */
export async function checkHostBackupVolumes(
  docker: VolumeDaemon,
  projectId: string,
  sources: readonly string[],
  restore = false,
): Promise<void> {
  for (const name of new Set(sources)) {
    if (isHostPathSource(name)) continue;
    const exists = await verifiedHostVolumeExists(docker, name, projectId, "existing-mount");
    if (!exists && restore && !(await ensureProjectVolume(docker, name, projectId))) ownershipConflict();
  }
}

/** Treat persisted scoped names and their logical spelling as the same volume. */
export function projectVolumeName(projectId: string, slug: string, source: string): string {
  const prefix = projectVolumePrefix(projectId);
  if (source.startsWith(prefix)) return source;
  const legacyPrefix = `openship-${slug}-`;
  return prefix + (source.startsWith(legacyPrefix) ? source.slice(legacyPrefix.length) : source);
}

/** Read-only resolution for deployment and container-less backup inventory. */
export async function resolveHostVolume(
  docker: VolumeInventory,
  projectId: string,
  slug: string,
  source: string,
  namespaced: boolean,
): Promise<{ name: string; exists: boolean }> {
  const name = namespaced ? projectVolumeName(projectId, slug, source) : source;
  const candidates = [name];
  if (namespaced && name !== source) candidates.push(ensureScopedVolumeName(slug, source));
  for (const candidate of candidates) {
    if (await verifiedHostVolumeExists(docker, candidate, projectId, "deployment")) {
      return { name: candidate, exists: true };
    }
  }
  return { name, exists: false };
}

/** Claim missing volumes before cutover. Docker's idempotent create may have
 * returned another writer's volume, so always check the persisted owner. */
export async function prepareHostVolumeBinds(
  docker: VolumeDaemon,
  projectId: string,
  slug: string,
  specs: readonly string[],
  namespaced: boolean,
): Promise<string[]> {
  const binds: string[] = [];
  for (const spec of specs) {
    const mount = parseVolumeMount(spec);
    if (!mount.source || isHostPathSource(mount.source)) {
      binds.push(spec);
      continue;
    }
    const { name: source, exists } = await resolveHostVolume(docker, projectId, slug, mount.source, namespaced);
    if (!exists && !(await ensureProjectVolume(docker, source, projectId)))
      ownershipConflict();
    binds.push(formatVolumeMount({ ...mount, source }));
  }
  return binds;
}
