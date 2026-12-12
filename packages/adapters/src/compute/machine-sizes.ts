import { AppError } from "@repo/core";
import type { ComputeMachineSize } from "@repo/contracts";

/** Exhaust one regional catalog; never present a partial page as the complete list. */
export async function collectMachineSizes(
  read: (cursor?: string) => Promise<{ sizes: ComputeMachineSize[]; next?: string }>,
) {
  const sizes = new Map<string, ComputeMachineSize>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    for (const size of page.sizes) sizes.set(size.id, size);
    cursor = page.next;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 32)
        throw new AppError("Invalid VM size catalog continuation.", 502);
      seen.add(cursor);
    }
  } while (cursor);
  return [...sizes.values()].sort(
    (a, b) => a.vcpus - b.vcpus || a.memoryGiB - b.memoryGiB || a.id.localeCompare(b.id),
  );
}
