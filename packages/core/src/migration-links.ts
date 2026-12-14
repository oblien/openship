import { isImportProvider, type ImportProvider } from "./provider-import";

export type MigrationSourceKind = "server" | "railway" | "vercel" | ImportProvider;

/** URL hints only select a source and a saved connection. The wizard owns every action. */
export function parseMigrationSource(value: unknown): MigrationSourceKind | null {
  return value === "server" || value === "railway" || value === "vercel" || isImportProvider(value)
    ? value
    : null;
}

export function migrationHref(source?: MigrationSourceKind | null, connectionId?: string): string {
  if (!source) return "/library/migrate";
  const query = new URLSearchParams({ from: source });
  if (connectionId && source !== "server") query.set("connectionId", connectionId);
  return "/library/migrate?" + query;
}
