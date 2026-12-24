import { MAX_DEPLOY_SERVICE_TARGETS } from "@repo/core";

/** null means the whole project; an empty explicit selection means nothing. */
export type MigrationServiceScope = Set<string> | null;

export function toggleMigrationService(
  scope: MigrationServiceScope,
  name: string,
  allNames: readonly string[],
): MigrationServiceScope {
  const next = new Set(scope ?? allNames);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  return next;
}

export function validMigrationServiceScope(
  scope: MigrationServiceScope,
  allNames: readonly string[] | null,
): boolean {
  if (scope === null) return true;
  return (
    allNames !== null &&
    scope.size > 0 &&
    scope.size <= MAX_DEPLOY_SERVICE_TARGETS &&
    [...scope].every((name) => allNames.includes(name))
  );
}

/** Include transitive dependencies once, including unresolved names so the form can block them. */
export function missingMigrationDependencies(
  scope: MigrationServiceScope,
  services: readonly { name: string; dependencies: readonly string[] }[],
): string[] {
  const dependencies = new Map(services.map((service) => [service.name, service.dependencies]));
  const selected = scope ?? new Set(dependencies.keys());
  const required = new Set(selected);
  for (const name of required) {
    for (const dependency of dependencies.get(name) ?? []) required.add(dependency);
  }
  return [...required].filter((name) => !selected.has(name));
}
