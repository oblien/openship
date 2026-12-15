import type { BackupSource } from "../types";

/**
 * Resolve a recorded artifact's source id against the sources visible NOW.
 *
 * The ids are not stable across a service's lifetime, because `listSources`
 * derives them from whichever of its two tiers answered: a live container's
 * mounts yield the physical name (`myproj_data`), while the DB fallback yields
 * a positional suffix (`myproj_data-0`). A backup captured while the container
 * was up therefore records an id the DB fallback never produces, and a restore
 * of that artifact into a stopped project failed with "restore target not
 * found" even though the volume was right there under a different label.
 *
 * Restore callers pass the recorded metadata. Only callers without an archive
 * can use the positional fallback without checking a recorded identity.
 */
export function matchBackupSource(
  sources: BackupSource[],
  targetSourceId: string,
  recorded?: Record<string, unknown>,
): BackupSource | null {
  const wanted = targetSourceId.trim();
  if (!wanted) return null;

  // Docker appends a mount index when no container is available. That alias
  // can also be another volume's real name. Never reinterpret a known source.
  if (recorded?.volumeSource !== undefined) {
    const physical = recorded.volumeSource;
    if (typeof physical !== "string" || !physical.trim()) return null;
    const matches = sources.filter(
      (s) => s.source === physical && (recorded.volumeType === undefined || s.type === recorded.volumeType),
    );
    if (matches.length === 1) return matches[0];
    const atTarget = matches.filter((s) => s.target === recorded.volumeTarget);
    return atTarget.length === 1 ? atTarget[0] : null;
  }

  // Legacy archives may lack a physical name. Accept a unique literal match,
  // but never guess that a numeric suffix was generated rather than user named.
  if (recorded) {
    const matches = sources.filter((s) => s.source === wanted || s.id === wanted);
    if (matches.length !== 1) return null;
    const match = matches[0]!;
    if (match.source !== wanted && /^-\d+$/.test(wanted.slice(match.source.length)) &&
        wanted.startsWith(match.source)) return null;
    return match;
  }

  const exact = sources.find((s) => s.id === wanted);
  if (exact) return exact;

  const byPhysical = sources.filter((s) => s.source === wanted);
  if (byPhysical.length === 1) return byPhysical[0];
  if (byPhysical.length > 1) return null;

  // The DB fallback's `${source}-${index}` shape, matched from the other
  // direction: a recorded `myproj_data-0` against a live `myproj_data`.
  const stripped = wanted.replace(/-\d+$/, "");
  if (stripped !== wanted) {
    const byStripped = sources.filter(
      (s) => s.id === stripped || s.source === stripped,
    );
    if (byStripped.length === 1) return byStripped[0];
  }

  return null;
}
