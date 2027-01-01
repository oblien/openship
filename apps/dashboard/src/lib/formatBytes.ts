/** Human-readable byte size (binary units). Shared across backup views so the
 *  size rendering stays consistent. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) {
    // Sampled rates can be fractional even when the byte counters are integers.
    const rounded = Math.round(bytes * 10) / 10;
    if (rounded === 0) return "<0.1 B";
    if (rounded < 1024) return `${rounded} B`;
  }
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
}
