/** Linux container mounts, shared by the editor and the deployment engine. */
export interface VolumeMount {
  source: string;
  target: string;
  options: string[];
}

export type VolumeKind = "named" | "bind" | "anonymous";

export interface ParsedVolume {
  raw: string;
  source: string;
  target: string | null;
  kind: VolumeKind;
  readOnly: boolean;
}

const MODE_FLAGS =
  "ro|rw|z|Z|cached|delegated|consistent|nocopy|private|rprivate|shared|rshared|slave|rslave";
const MODE_FLAG = new RegExp(`^(?:${MODE_FLAGS})$`);

/** A trailing short-form mode is itself comma-separated (`:ro,z` /
 * `:ro,nocopy`), so the whole list has to come off as one suffix before the
 * source and target are read. This shares MODE_FLAG's list with the mount
 * parser rather than growing a second, narrower definition downstream. */
const MODE_SUFFIX = new RegExp(`:(?:${MODE_FLAGS})(?:,(?:${MODE_FLAGS}))*$`);

/** Split one compose short-form volume spec into its path body and trailing mode. */
export function splitVolumeModeSuffix(spec: string): {
  body: string;
  mode: string;
} {
  const mode = spec.match(MODE_SUFFIX)?.[0] ?? "";
  return { body: mode ? spec.slice(0, -mode.length) : spec, mode };
}

export function isHostPathSource(source: string): boolean {
  return (
    source.startsWith("/") ||
    source.startsWith("./") ||
    source.startsWith("../") ||
    source.startsWith("~")
  );
}

/** Only Docker volume names are safe authored sources; paths, interpolation and
 * ambiguous spellings must never become host binds through a later resolver. */
export function isHostMountSource(source: string): boolean {
  return source !== "" && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(source);
}

/** Target-only mounts (including app-relative paths) have no host source. */
export function findHostMountVolumes(volumes?: readonly string[] | null): string[] {
  return (volumes ?? []).filter((volume) => isHostMountSource(parseVolumeMount(volume).source));
}

/** Keep every mount option when editing the source or destination independently. */
export function parseVolumeMount(raw: string): VolumeMount {
  const parts = raw.trim().split(":");
  const last = parts[parts.length - 1]!;
  const modes = last.split(",");
  const options = parts.length > 1 && modes.every((mode) => MODE_FLAG.test(mode)) ? modes : [];
  if (options.length) parts.pop();
  const target = parts.pop() ?? "";
  return { source: parts.join(":"), target, options };
}

/** These binds need the repository to be prepared before creating a container. */
export function hasRelativeVolumeMounts(volumes?: readonly string[] | null): boolean {
  return Boolean(volumes?.some(raw => {
    const { source } = parseVolumeMount(raw);
    return source === "." || source === ".." || source.startsWith("./") || source.startsWith("../");
  }));
}

export function formatVolumeMount(mount: VolumeMount): string {
  const source = mount.source.trim();
  const target = mount.target.trim();
  const path = source ? `${source}:${target}` : target;
  return mount.options.length ? `${path}:${mount.options.join(",")}` : path;
}

/** The existing measurement shape; editor-only options do not leak into API output. */
export function parseVolumeSpec(raw: string): ParsedVolume {
  const { source, target, options } = parseVolumeMount(raw);
  return {
    raw,
    source,
    target: target || null,
    kind: !source ? "anonymous" : isHostPathSource(source) ? "bind" : "named",
    readOnly: options.includes("ro"),
  };
}
