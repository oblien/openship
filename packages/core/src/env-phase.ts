/** Project variables are shared by default, including releases saved before phase selection. */
export const ENV_PHASES = ["both", "build", "runtime"] as const;
export type EnvPhase = (typeof ENV_PHASES)[number];
export type EnvPhases = Record<string, EnvPhase>;

export function envForPhase(
  values: Record<string, string>,
  phases: EnvPhases | undefined,
  target: Exclude<EnvPhase, "both">,
): Record<string, string> {
  if (!phases) return values;
  return Object.fromEntries(Object.entries(values).filter(([key]) =>
    !Object.hasOwn(phases, key) || phases[key] === "both" || phases[key] === target,
  ));
}

export function captureProjectEnv(rows: ReadonlyArray<{
  key: string; value: string; phase?: EnvPhase; externalSecret?: unknown;
}>) {
  const saved = rows.filter(row => !row.externalSecret);
  const values = Object.fromEntries(saved.map(row => [row.key, row.value]));
  const phases: EnvPhases = Object.fromEntries(saved.flatMap(row =>
    row.phase && row.phase !== "both" ? [[row.key, row.phase]] : [],
  ));
  return { values, phases };
}
