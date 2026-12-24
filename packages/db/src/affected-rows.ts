/** Driver-independent write count without returning the rows (which can include large JSON values). */
export function affectedRows(result: { rowCount: number | null } | { affectedRows?: number }) {
  return ("rowCount" in result ? result.rowCount : result.affectedRows) ?? 0;
}
