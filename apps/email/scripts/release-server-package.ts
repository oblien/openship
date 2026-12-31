type DependencyMap = Record<string, string>;

// Cheerio's selector adapter still imports the domhandler guards from domutils.
// Only this reviewed compatibility patch belongs in the production bundle.
const DOMUTILS_VERSION = '4.1.2';
const DOMUTILS_PACKAGE = `domutils@${DOMUTILS_VERSION}`;
export const DOMUTILS_PATCH = `patches/${DOMUTILS_PACKAGE}.patch`;

function dependencyMap(value: unknown, label: string): DependencyMap {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a package-to-version map`);
  }
  for (const [name, version] of Object.entries(value)) {
    if (typeof version !== 'string' || !version.trim() || version.startsWith('workspace:')) {
      throw new Error(`Release ${label} has an invalid or workspace-coupled version for "${name}"`);
    }
  }
  return Object.fromEntries(Object.entries(value)) as DependencyMap;
}

/** Shared by the container and tarball builder. Never carry install hooks or dev dependencies. */
export function createReleaseServerPackage(source: Record<string, unknown>) {
  const dependencies = dependencyMap(source.dependencies, 'dependencies');
  const overrides = dependencyMap(source.overrides, 'overrides');
  for (const [name, version] of Object.entries(overrides)) {
    // Only propagate an explicit runtime dependency's reviewed version policy.
    // Reject nested selectors, aliases and unrelated overrides instead of silently
    // losing a security constraint when synthesizing the production manifest.
    const registryPackage = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name);
    const registryRange = /^[~^<>=*v\d][\dA-Za-z.*+~^<>=| -]*$/.test(version);
    if (
      !registryPackage ||
      !registryRange ||
      !Object.hasOwn(dependencies, name) ||
      dependencies[name] !== version
    ) {
      throw new Error(`Release override "${name}" must match its explicit runtime dependency`);
    }
  }
  const patches = dependencyMap(source.patchedDependencies, 'patchedDependencies');
  const needsPatch = !!dependencies.cheerio || !!dependencies.domutils;
  if (
    Object.keys(patches).length !== (needsPatch ? 1 : 0) ||
    (needsPatch &&
      (overrides.domutils !== DOMUTILS_VERSION || patches[DOMUTILS_PACKAGE] !== DOMUTILS_PATCH))
  ) {
    throw new Error('Webmail requires the reviewed domutils compatibility patch');
  }
  return {
    name: '@zero/server',
    version: source.version ?? '0.0.0',
    private: true,
    type: 'module',
    scripts: { start: 'bun run src/main.ts' },
    dependencies,
    ...(Object.keys(overrides).length ? { overrides } : {}),
    ...(needsPatch ? { patchedDependencies: { [DOMUTILS_PACKAGE]: DOMUTILS_PATCH } } : {}),
  };
}
