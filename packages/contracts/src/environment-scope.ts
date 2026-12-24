import { Type } from "@sinclair/typebox";
import { AppError, ENV_PHASES, ENVIRONMENTS, type Environment } from "@repo/core";

/** One schema and parser backed by the canonical environment list in @repo/core. */
export const EnvironmentScopeSchema = Type.Union(
  ENVIRONMENTS.map((environment) => Type.Literal(environment)),
);

export const EnvPhaseSchema = Type.Union(ENV_PHASES.map(phase => Type.Literal(phase)));
export const EnvPhasesSchema = Type.Record(Type.String({ minLength: 1, maxLength: 256 }), EnvPhaseSchema, { maxProperties: 100 });

export function parseOptionalEnvironmentScope(value: unknown): Environment | undefined {
  if (value === undefined) return undefined;

  if (typeof value !== "string" || !ENVIRONMENTS.includes(value as Environment)) {
    throw new AppError(`environment must be one of: ${ENVIRONMENTS.join(", ")}`, 400);
  }

  return value as Environment;
}
