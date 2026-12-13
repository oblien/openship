import { getNodeValue, parseTree, type Node, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

type Section = Record<string, unknown>;
export const manifestSection = (value: unknown): value is Section =>
  value !== null &&
  typeof value === "object" &&
  (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype);

// JSONC normally keeps the last value. Never let a second field silently
// hide bindings or replace an entire environment in a provisioning preview.
function hasDuplicateKeys(node: Node): boolean {
  const children = node.children;
  if (!children) return false;
  if (node.type === "object") {
    const names = children.map((property) => property.children?.[0]?.value);
    if (new Set(names).size !== names.length) return true;
  }
  return children.some(hasDuplicateKeys);
}

// The scan and preview share a repository snapshot. Keep the parse only for
// its lifetime and invalidate it if the loader replaces the file contents.
const parsed = new WeakMap<
  Record<string, string>,
  { file: string; source: string; base: Section }
>();

export function workerManifest(contents: Record<string, string>, file: string) {
  const source = contents[file];
  if (!source || source.length > 512 * 1024) return;
  const cached = parsed.get(contents);
  if (cached?.file === file && cached.source === source) return cached.base;
  try {
    let base: unknown;
    if (file.endsWith(".toml")) base = parseToml(source);
    else {
      const errors: ParseError[] = [];
      const tree = parseTree(source, errors, { allowTrailingComma: true });
      if (!tree || errors.length || hasDuplicateKeys(tree)) return;
      base = getNodeValue(tree);
    }
    if (!manifestSection(base) || (base.env !== undefined && !manifestSection(base.env))) return;
    parsed.set(contents, { file, source, base });
    return base;
  } catch {
    // diagnostics-ignore: Reject invalid manifests without reporting parser text
    // that can contain credentials from the submitted source.
    return;
  }
}

export function hasWorkerEntry(base: Section | undefined) {
  const entry = (section: unknown) =>
    manifestSection(section) && typeof section.main === "string" && !!section.main.trim();
  return entry(base) || (manifestSection(base?.env) && Object.values(base.env).some(entry));
}
