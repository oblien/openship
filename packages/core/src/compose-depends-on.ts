import type { ComposeAdvanced } from "./types";

/**
 * Long-form `depends_on` startup conditions, normalized to the
 * `service.advanced.dependsOnConditions` map the deploy pipeline waits on.
 *
 * Shared for the same reason the mount fold is: there are two importers — the
 * API's YAML parser and the CLI's `docker compose config --format json` reader —
 * and the CLI one carried only the dependency NAMES (`dependsOn: ["db"]`), so a
 * synced stack started `api` while `db` was still initializing. One reader keeps
 * "wait for service_healthy" meaningful on both doors.
 *
 * `service_started` — the compose default — is the absence of a gate, so it is
 * never stored: `dependsOn` alone already means "start the dependency first".
 * An unknown condition is a BLOCKING issue (the file asked for startup ordering
 * we cannot honor); `required: false` / `restart: true` are reported but not
 * blocking, matching the API door — both are unmodeled there too, and the
 * dependency stays required either way.
 */
export function readComposeDependsOnConditions(raw: unknown): {
  config: Pick<ComposeAdvanced, "dependsOnConditions">;
  issues: { field: string; reason: string; blocking?: boolean }[];
} {
  const config: Pick<ComposeAdvanced, "dependsOnConditions"> = {};
  const issues: { field: string; reason: string; blocking?: boolean }[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { config, issues };

  const conditions: NonNullable<ComposeAdvanced["dependsOnConditions"]> = {};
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
