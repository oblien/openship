import { ENV_MASK, isMaskedValue, type EnvPhase } from "@repo/core";
import type { EnvironmentVariableRow } from "@/components/import-project/types";
import { parseDotenv, serializeDotenv } from "./dotenv";

export function environmentToText(rows: readonly EnvironmentVariableRow[]) {
  return serializeDotenv(
    rows
      .filter(
        (row) =>
          row.key.trim() || row.value || row.preserveValue || row.originalKey || row.sourceId,
      )
      .map((row) => ({
        key: row.key,
        value: row.preserveValue ? ENV_MASK : row.value,
      })),
  );
}

/** Match existing rows by name to retain saved-value and service-source identities. */
export function environmentFromText(
  text: string,
  rows: readonly EnvironmentVariableRow[],
  readOnlyKeys: readonly string[] = [],
): EnvironmentVariableRow[] {
  const parsed = parseDotenv(text, { strict: true });
  const previous = new Map(rows.map((row) => [row.key.trim(), row]));
  const next = new Map(parsed.map((row) => [row.key, row]));
  for (const row of rows) {
    const replacement = next.get(row.key.trim());
    if (row.removalDisabled && !replacement) throw new Error("Protected variable removed");
    if (
      readOnlyKeys.includes(row.key) &&
      (!replacement || replacement.value !== (row.preserveValue ? ENV_MASK : row.value))
    )
      throw new Error("Linked variable changed");
  }
  return parsed.map(({ key, value }) => {
    const original = previous.get(key);
    const preserved = original?.preserveValue || (original && isMaskedValue(original.value));
    if (isMaskedValue(value) && !preserved)
      throw new Error("Saved value placeholder has no source");
    if (preserved && isMaskedValue(value)) return { ...original, key };
    if (original && value === original.value && !original.preserveValue)
      return { ...original, key };
    return { ...original, key, value, preserveValue: false, visible: true };
  });
}

/** File imports keep existing entries. Explicit pastes replace values in the
 * selected scope. Check the entire import before changing the shared draft. */
export function mergeEnvironmentImport(
  rows: EnvironmentVariableRow[],
  entries: ReturnType<typeof parseDotenv>,
  scope: EnvPhase | undefined,
  keepExisting: boolean,
  emptyRow?: EnvironmentVariableRow,
) {
  const indices = new Map(rows.map((row, index) => [row.key.trim(), index]));
  const next = [...rows];
  const changed: EnvironmentVariableRow[] = [];
  let added = 0;

  for (const { key, value } of entries) {
    const index = indices.get(key);
    if (index === undefined) {
      const row = { key, value, visible: true, ...(scope && scope !== "both" && { phase: scope }) };
      indices.set(key, next.length);
      next.push(row);
      changed.push(row);
      added++;
    } else {
      const existing = next[index];
      if (scope && (existing.phase ?? "both") !== scope) {
        return { ok: false as const, key, phase: existing.phase ?? "both" };
      }
      if (keepExisting) continue;
      const row = { ...existing, value, preserveValue: false };
      next[index] = row;
      changed.push(row);
    }
  }
  return {
    ok: true as const,
    rows: emptyRow && !emptyRow.key && !emptyRow.value ? next.filter(row => row !== emptyRow) : next,
    changed,
    added,
    updated: changed.length - added,
  };
}
