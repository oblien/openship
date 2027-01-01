import { normalizeProjectRootDirectory, type ManagedPackageManager } from "@repo/core";

const MAX_BRACE_EXPANSIONS = 256;

// Match repository-supplied wildcards directly to avoid regex backtracking.

/** The first `{a,b}` group with no other such group inside it. */
function findBraceGroup(pattern: string): { open: number; close: number } | undefined {
  const groups: { open: number; hasChoice: boolean }[] = [];
  for (let at = 0; at < pattern.length; at++) {
    if (pattern[at] === "{") groups.push({ open: at, hasChoice: false });
    else if (pattern[at] === "," && groups.length) groups.at(-1)!.hasChoice = true;
    else if (pattern[at] === "}") {
      const group = groups.pop();
      // Package managers read a group without a comma as plain text.
      if (group?.hasChoice) return { open: group.open, close: at };
    }
  }
}

/** Expand `{a,b}` groups. A pattern with too many combinations stays literal. */
function expandBraces(pattern: string): string[] {
  const expanded: string[] = [];
  const pending = [pattern];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const group = findBraceGroup(next);
    if (!group) {
      expanded.push(next);
      continue;
    }
    for (const choice of next.slice(group.open + 1, group.close).split(",")) {
      pending.push(next.slice(0, group.open) + choice + next.slice(group.close + 1));
      if (pending.length + expanded.length > MAX_BRACE_EXPANSIONS) return [pattern];
    }
  }
  return expanded;
}

/** Length of the glob token at `at` when it matches `char`, otherwise 0. */
function matchesCharacter(char: string, glob: string, at: number): number {
  if (glob[at] === "?") return 1;
  const close = glob[at] === "[" ? glob.indexOf("]", at + 2) : -1;
  if (close < 0) return glob[at] === char ? 1 : 0;

  const negated = glob[at + 1] === "!" || glob[at + 1] === "^";
  let included = false;
  for (let i = at + (negated ? 2 : 1); i < close; i++) {
    const isRange = glob[i + 1] === "-" && i + 2 < close;
    const last = isRange ? glob[i + 2]! : glob[i]!;
    if (char >= glob[i]! && char <= last) included = true;
    if (isRange) i += 2;
  }
  return included === negated ? 0 : close - at + 1;
}

function matchesSegment(segment: string, glob: string): boolean {
  let at = 0;
  let globAt = 0;
  // Only the latest * can need to consume more, so there is nothing else to retry.
  let star = -1;
  let starEnd = 0;
  while (at < segment.length) {
    const matched = glob[globAt] === "*" ? 0 : matchesCharacter(segment[at]!, glob, globAt);
    if (matched) {
      at++;
      globAt += matched;
    } else if (glob[globAt] === "*") {
      star = globAt++;
      starEnd = at;
    } else if (star >= 0) {
      globAt = star + 1;
      at = ++starEnd;
    } else {
      return false;
    }
  }
  while (glob[globAt] === "*") globAt++;
  return globAt === glob.length;
}

function matchesExpandedPattern(normalizedRoot: string, normalizedPattern: string): boolean {
  if (!normalizedRoot || !normalizedPattern) {
    return false;
  }

  const directories = normalizedRoot.split("/");
  // How many directory segments the pattern segments so far can have consumed.
  let reachable = new Set([0]);
  const globs = normalizedPattern.split("/");
  for (const [index, glob] of globs.entries()) {
    const next = new Set<number>();
    for (const at of reachable) {
      if (glob === "**") {
        // A trailing ** needs a directory; elsewhere it may match none.
        const from = index === globs.length - 1 ? at + 1 : at;
        for (let to = from; to <= directories.length; to++) next.add(to);
      } else if (at < directories.length && matchesSegment(directories[at]!, glob)) {
        next.add(at + 1);
      }
    }
    reachable = next;
  }

  return reachable.has(directories.length);
}

/** Compile once per manifest so root discovery and the installer agree on membership. */
export function workspacePatterns(patterns: string[], manager?: ManagedPackageManager) {
  const included: string[] = [];
  const excluded: string[] = [];
  const literals = new Set<string>();
  for (const [index, pattern] of patterns.entries()) {
    const negative = pattern.startsWith("!");
    const path = normalizeProjectRootDirectory(negative ? pattern.slice(1) : pattern);
    if (!path) continue;
    if (!negative && !/[*?[\]{}]/.test(path)) {
      literals.add(path);
      continue;
    }
    const expanded = expandBraces(path).map(normalizeProjectRootDirectory);
    if (negative) {
      // npm drops an exclusion once a later positive pattern falls inside it.
      if (manager === "npm" && patterns.some((later, at) =>
        at > index && !later.startsWith("!") &&
        expanded.some((glob) => matchesExpandedPattern(normalizeProjectRootDirectory(later), glob)),
      )) continue;
      excluded.push(...expanded);
    } else {
      included.push(...expanded);
    }
  }
  function matches(rootDirectory: string) {
    const root = normalizeProjectRootDirectory(rootDirectory);
    // Bun always includes a directory listed by name.
    const listed = literals.has(root);
    if (manager === "bun" && listed) return true;
    const match = (glob: string) => matchesExpandedPattern(root, glob);
    return (listed || included.some(match)) && !excluded.some(match);
  }
  return { matches, literals: [...literals].filter(matches) };
}
