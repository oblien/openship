/** Docker /system/df's writable layers and named volumes are application data.
 * Image layers, build cache and the OS are shared; never add them per project.
 * This consumes the sized disk-usage response, not an unsized container list. */
export interface DockerStorageSnapshot {
  LayersSize?: number;
  BuildCache?: Array<{ Size?: number; Shared?: boolean }>;
  Containers?: Array<{
    SizeRw?: number;
    Labels?: Record<string, string>;
    Mounts?: Array<{ Type?: string; Name?: string }>;
  }>;
  Volumes?: Array<{ Name: string; Labels?: Record<string, string>; UsageData?: { Size?: number } }>;
}

export function dockerProjectStorage(
  snapshot: DockerStorageSnapshot,
  projects: Array<{ id: string; slug?: string | null }>,
) {
  type Storage = { layers: number; volumes: number };
  const sizes = new Map<string, Storage | null>(projects.map(p => [p.id, { layers: 0, volumes: 0 }]));
  // null means at least one unowned mount or multiple distinct projects.
  const owners = new Map<string, string | null>();
  const add = (id: string, field: keyof Storage, value: number | undefined) => {
    const current = sizes.get(id);
    if (!current) return;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) current[field] += value;
    else sizes.set(id, null);
  };
  for (const container of snapshot.Containers ?? []) {
    const id = container.Labels?.["openship.project"];
    // Engines using an omitempty integer omit SizeRw for an empty writable
    // layer. /system/df still measured it; negative sizes remain unavailable.
    if (id) add(id, "layers", container.SizeRw === undefined ? 0 : container.SizeRw);
    for (const mount of container.Mounts ?? [])
      if (mount.Type === "volume" && mount.Name) {
        const previous = owners.get(mount.Name);
        if (previous === undefined) owners.set(mount.Name, id || null);
        else if (previous !== id) owners.set(mount.Name, null);
      }
  }
  for (const volume of snapshot.Volumes ?? []) {
    const attached = owners.get(volume.Name);
    const label = volume.Labels?.["openship.project"];
    // Only exclusive volumes belong in project totals. Even an unlisted
    // container can make a volume shared, and conflicting labels are ambiguous.
    if (attached === null || (attached && label && label !== attached)) continue;
    const id = attached ?? label;
    if (id) add(id, "volumes", volume.UsageData?.Size);
  }
  return projects.map(({ id }) => {
    const storage = sizes.get(id);
    return storage ? { id, bytes: storage.layers + storage.volumes, storage } : { id, bytes: null };
  });
}

/** Host-wide totals from the same sized inventory, without exposing
 * other tenants' names, mounts, image tags or build commands. */
export function dockerStorageTotals(snapshot: DockerStorageSnapshot) {
  const size = (value?: number) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const sum = (values: (number | undefined)[]) => {
    let total = 0;
    for (const value of values) {
      const bytes = size(value);
      if (bytes === null) return null;
      total += bytes;
    }
    return total;
  };
  return {
    images: size(snapshot.LayersSize),
    layers: sum((snapshot.Containers ?? []).map(c => c.SizeRw ?? 0)),
    volumes: sum((snapshot.Volumes ?? []).map(v => v.UsageData?.Size)),
    // Docker reports shared build records again in LayersSize.
    cache: sum((snapshot.BuildCache ?? []).filter(record => !record.Shared).map(record => record.Size)),
  };
}
