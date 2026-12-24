import type { ComposeAdvanced } from "./types";

/** Normalize long-form dependency gates for YAML imports and Docker Compose JSON.
 * The default service_started gate is implicit. Unsupported conditions block
 * deployment, while unmodeled restart and optionality flags produce warnings. */
export function readComposeDependsOnConditions(raw: unknown): {
  config: Pick<ComposeAdvanced, "dependsOnConditions">;
  issues: { field: string; reason: string; blocking?: boolean }[];
} {
  const config: Pick<ComposeAdvanced, "dependsOnConditions"> = {};
  const issues: { field: string; reason: string; blocking?: boolean }[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { config, issues };

  const conditions: NonNullable<ComposeAdvanced["dependsOnConditions"]> = Object.create(null);
  for (const [name, entry] of Object.entries(raw)) {
    const settings = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const condition = settings.condition ?? "service_started";
    if (
      condition === "service_started" ||
      condition === "service_healthy" ||
      condition === "service_completed_successfully"
    ) {
      if (condition !== "service_started") conditions[name] = condition;
    } else {
      issues.push({
        field: "depends_on",
        blocking: true,
        reason: "A dependency has an unsupported startup condition.",
      });
    }
    if (settings.required === false || settings.restart === true) {
      issues.push({
        field: "depends_on",
        reason:
          "Optional dependencies and automatic dependency restarts are not modeled; dependencies remain required startup dependencies.",
      });
    }
  }
  if (Object.keys(conditions).length) config.dependsOnConditions = conditions;
  return { config, issues };
}
