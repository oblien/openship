import { COMPOSE_FILES, normalizeProjectRootDirectory } from "@repo/core";
import { ComposeConfigurationError } from "../compose-configuration-error";

/** Thrown when a declared `composePath` has no compose file behind it. */
export class ComposePathNotFoundError extends ComposeConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = "ComposePathNotFoundError";
  }
}

/** Where a declared compose path points, before we've looked at the tree. */
export interface DeclaredComposeTarget {
  /** Directory to snapshot, repo-relative ("" = the repo root). */
  directory: string;
  /** Filenames to accept in it, in priority order — exactly one for a file path. */
  candidates: string[];
}

/**
 * Split a declared compose path into "which directory" and "which filenames".
 * Pure — the caller does the single directory listing.
 *
 * File-vs-directory is decided by the YAML extension, NOT by the standard
 * compose filenames: matching only `docker-compose.yml`/`compose.yml` would treat
 * `deploy/stack.yml` as a directory of that name, losing the non-standard
 * filename support that is half the point of accepting a file path.
 */
export function parseDeclaredComposePath(composePath: string): DeclaredComposeTarget {
  const normalized = normalizeProjectRootDirectory(composePath);
  const segments = normalized ? normalized.split("/") : [];

  // `..` can't be resolved against a repo we only have a listing for, and would
  // escape the checkout.
  if (segments.some((segment) => segment === "..")) {
    throw new ComposePathNotFoundError(
      `Compose path "${composePath}" must be inside the repository (no "..").`,
    );
  }

  const basename = segments.at(-1) ?? "";
  if (/\.ya?ml$/i.test(basename)) {
    return { directory: segments.slice(0, -1).join("/"), candidates: [basename] };
  }
  return { directory: normalized, candidates: [...COMPOSE_FILES] };
}

/** Match webhook paths using the same directory separators as the repository scan. */
export function composeCouldHaveChanged(composePath: string | null | undefined, changedPaths: string[]): boolean {
  const declared = normalizeProjectRootDirectory(composePath ?? undefined);
  return changedPaths.some((rawPath) => {
    const changed = normalizeProjectRootDirectory(rawPath);
    // openship.json can declare the complete native service set and its build args.
    const filename = changed.slice(changed.lastIndexOf("/") + 1).toLowerCase();
    if (filename === "openship.json" || COMPOSE_FILES.some((name) => name === filename)) return true;
    return !!declared && (changed === declared || changed.startsWith(`${declared}/`));
  });
}
