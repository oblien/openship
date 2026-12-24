import { parseDockerfile } from "@repo/adapters";
import { matchesAny, normalizeRepoPath, normalizeRepoPattern } from "@repo/core";
import { reportCaughtError } from "@repo/core/diagnostics";
import type { GitRepository } from "../../git/types";

/**
 * Distinct Dockerfiles often share the repo root as their build context.
 * Only prune a build when we can account for ALL its local inputs. In
 * particular, the Dockerfile's parent directory alone proves nothing.
 */
function dockerfileUsesChanges(source: string, files: readonly string[]): boolean {
  if (
    source.length > 64 * 1024 ||
    source.includes("<<") ||
    /^\s*#\s*(?:escape\s*=|syntax\s*=\s*(?!docker\/dockerfile:1(?:\s|$)))/im.test(source)
  )
    return true;

  const { instructions, warnings } = parseDockerfile(source);
  if (warnings.length || !instructions.some((line) => line.keyword === "FROM")) return true;
  const inputs: string[] = [];
  for (const line of instructions) {
    if (line.keyword === "OTHER" || line.keyword === "ONBUILD") return true;
    if (line.keyword === "RUN") {
      // A bind mount can read anything from the context. Check every mount,
      // including repeated flags, before ruling out this build.
      if (/--mount(?!=type=(?:cache|secret|ssh|tmpfs)(?:,|\s|$))/i.test(line.raw)) return true;
      continue;
    }
    if (line.keyword !== "COPY" && line.keyword !== "ADD") continue;
    if (Object.hasOwn(line.flags, "from")) continue; // stage or image, not the local context
    if (Object.keys(line.flags).some((key) => !["parents", "link", "chown", "chmod"].includes(key)))
      return true;
    const args = line.value.split(/\s+/);
    if (args.length < 2) return true;
    for (const input of args.slice(0, -1)) {
      // Reject variables, JSON/quoted forms, escaping and unsupported globs.
      if (!/^[a-zA-Z0-9_./@*+-]+$/.test(input)) return true;
      const pattern = normalizeRepoPattern(input);
      if (!pattern || !normalizeRepoPattern(pattern + "/**") || inputs.length >= 128) return true;
      inputs.push(pattern + "/**");
    }
  }
  return !inputs.length || files.some((file) => matchesAny(file, inputs));
}

export async function sharedContextUsesChanges(
  repository: Pick<GitRepository, "file">,
  sha: string,
  dockerfile: string,
  files: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  const path = normalizeRepoPath(dockerfile);
  if (!path || files.includes(path) || files.includes(path + ".dockerignore")) return true;
  try {
    const file = await repository.file(path, sha, signal);
    return file.size > 64 * 1024 || dockerfileUsesChanges(file.content, files);
  } catch (error) {
    reportCaughtError(error, "platform/engine/modules/deployments/compose/build-inputs");
    return true;
  }
}
