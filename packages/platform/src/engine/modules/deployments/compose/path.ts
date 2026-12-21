import { COMPOSE_FILES, composeBuildIssues, normalizeProjectRootDirectory } from "@repo/core";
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
  if (isComposeFilePath(basename)) {
    return { directory: segments.slice(0, -1).join("/"), candidates: [basename] };
  }
  return { directory: normalized, candidates: [...COMPOSE_FILES] };
}

/**
 * Resolve a compose service's `build.context` to a path relative to the CLONE
 * ROOT, which is what BuildConfig.rootDirectory means.
 *
 * Compose resolves `build.context` relative to the compose FILE's directory, not
 * the repo root — so for a compose file at `deploy/docker-compose/`, `build: ./api`
 * means `deploy/docker-compose/api` and `build: ../../api` means `api`. Using the
 * raw value (as this did before) silently built the wrong directory for every
 * compose file that isn't at the repo root.
 *
 * `..` is resolved rather than rejected: pointing back at the repo root is normal
 * for a compose file kept in a `deploy/` subfolder. Escaping ABOVE the clone root
 * is refused. Falling back to another directory would silently build a different
 * artifact than the compose file requested.
 *
 * The directory half is normalized by the shared `normalizeProjectRootDirectory`
 * rather than a local regex pair, so a repo-relative directory means the same
 * thing here as everywhere else. That also makes the two halves symmetric — the
 * local version split the CONTEXT on `[\\/]` but the DIRECTORY on `/` only, so a
 * backslash or stray whitespace in the directory produced a literally broken path.
 */
export function resolveComposeBuildContext(composeDirectory: string, context: string): string {
  const invalid = composeBuildIssues(context)[0];
  if (invalid) {
    throw new Error(`Invalid Compose build context: ${invalid.reason}`);
  }

  // Already maps "." / "./" / "" → "", so no special-casing is needed below.
  const normalizedDirectory = normalizeProjectRootDirectory(composeDirectory);
  const segments = [...normalizedDirectory.split("/"), ...context.trim().split(/[\\/]/)].filter(
    (segment) => segment.length > 0 && segment !== ".",
  );

  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment !== "..") {
      resolved.push(segment);
      continue;
    }
    if (resolved.length === 0) {
      throw new Error("Invalid Compose build context: path escapes the linked repository.");
    }
    resolved.pop();
  }

  return resolved.join("/");
}

/** A declared file or folder takes precedence, including an explicit repository root. */
export function composeBuildDirectory(snapshot: {
  rootDirectory?: string | null;
  composePath?: string | null;
}): string {
  return snapshot.composePath?.trim()
    ? parseDeclaredComposePath(snapshot.composePath).directory
    : (snapshot.rootDirectory ?? "");
}

function isComposeFilePath(path: string): boolean {
  return /\.ya?ml$/i.test(path);
}

/** A declared folder selects a standard Compose file, not every file below it. */
export function composeCouldHaveChanged(composePath: string | null | undefined, changedPaths: string[]): boolean {
  const declared = normalizeProjectRootDirectory(composePath ?? undefined);
  return changedPaths.some((rawPath) => {
    const changed = normalizeProjectRootDirectory(rawPath);
    // openship.json can declare the complete native service set and its build args.
    const filename = changed.slice(changed.lastIndexOf("/") + 1).toLowerCase();
    if (filename === "openship.json" || COMPOSE_FILES.some((name) => name === filename)) return true;
    return isComposeFilePath(declared) && changed === declared;
  });
}
