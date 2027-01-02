/**
 * Slug-scoped names for legacy Docker volumes, migration and Swarm.
 * Docker deployment and backup resolve these names together with immutable
 * project names and verify ownership in docker-project-volume.ts.
 */

import { formatVolumeMount, isHostPathSource, parseVolumeMount } from "@repo/core";

/** The project-scoped Docker volume name for a bare compose volume name. */
export function scopedVolumeName(slug: string, name: string): string {
  return `openship-${slug}-${name}`;
}

/**
 * `scopedVolumeName` for a source that may ALREADY carry this project's prefix.
 *
 * `scopedVolumeName` is deliberately unconditional — the migration importer relies on
 * that to claim a foreign volume whose name happens to look scoped. But a source read
 * back out of our OWN `service.volumes` column may already be stored scoped, and
 * prefixing it twice names a volume that has never existed. Docker then creates it
 * empty on mount, so a backup archives nothing and a restore writes where nothing
 * reads. Both deployment and backup use this guard.
 */
export function ensureScopedVolumeName(slug: string, source: string): string {
  const prefix = `openship-${slug}-`;
  return source.startsWith(prefix) ? source : scopedVolumeName(slug, source);
}

/**
 * A volume source that is a HOST PATH (bind mount), not a named volume. Named
 * volumes get scoped; bind mounts must pass through untouched. Covers the `~`
 * (home) case that the legacy backup classifier missed.
 */
export { isHostPathSource } from "@repo/core";

/**
 * Rewrite each NAMED volume in a list of raw compose volume specs to its
 * project-scoped name. Bind mounts and anonymous (single-segment) volumes are
 * returned unchanged. When `enabled` is false (grandfathered pre-migration
 * services) the input is returned verbatim so existing data keeps its bare name.
 * Idempotent: an already-scoped source is left alone.
 */
export function scopeVolumeBinds(
  slug: string,
  rawVolumes: string[],
  enabled: boolean,
): string[] {
  if (!enabled) return rawVolumes;
  return rawVolumes.map((spec) => {
    const mount = parseVolumeMount(spec);
    if (!mount.source || isHostPathSource(mount.source)) return spec;
    return formatVolumeMount({ ...mount, source: ensureScopedVolumeName(slug, mount.source) });
  });
}
