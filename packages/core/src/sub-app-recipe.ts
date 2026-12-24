import { categoryServesFiles, STACKS, type StackDefinition, type StackId } from "./stacks";

/** Service rows without an explicit monorepo kind use the Compose pipeline. */
export function serviceKind(service?: { kind?: string | null } | null): "compose" | "monorepo" {
  return service?.kind === "monorepo" ? "monorepo" : "compose";
}

/** A source-built sub-app with a frontend or static stack serves files when its resolved recipe has no start command. */
export function isStaticService(service: {
  kind?: string | null;
  framework?: string | null;
  startCommand?: string | null;
}): boolean {
  if (serviceKind(service) !== "monorepo") return false;
  if (service.startCommand?.trim()) return false;
  const framework = service.framework;
  if (!framework || !Object.hasOwn(STACKS, framework)) return false;
  return categoryServesFiles((STACKS[framework as StackId] as StackDefinition).category);
}

/** An unset sub-app field inherits the project setting. An explicit empty command overrides it. */
export function resolveSubAppRecipe(
  service: {
    kind?: string | null;
    framework?: string | null;
    installCommand?: string | null;
    buildCommand?: string | null;
    startCommand?: string | null;
  },
  snapshot: {
    framework?: string | null;
    installCommand?: string | null;
    buildCommand?: string | null;
    startCommand?: string | null;
  },
): {
  kind: "compose" | "monorepo";
  framework: string | null;
  installCommand: string | null;
  buildCommand: string | null;
  startCommand: string | null;
} {
  return {
    kind: serviceKind(service),
    framework: service.framework ?? snapshot.framework ?? null,
    installCommand: service.installCommand ?? snapshot.installCommand ?? null,
    buildCommand: service.buildCommand ?? snapshot.buildCommand ?? null,
    startCommand: service.startCommand ?? snapshot.startCommand ?? null,
  };
}
