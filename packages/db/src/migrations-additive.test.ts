import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Guard: no migration may ADD a NOT NULL column without a DEFAULT.
//
// Two reasons this is unsafe:
//   1. It fails at migrate time on any table that already has rows.
//   2. It breaks cross-version dump/ingest (cloud transfer / project transfer):
//      an OLDER dump omits the column, Drizzle emits DEFAULT for it, and with no
//      default that's a NULL → NOT NULL violation on the newer receiver. The
//      companion filterRowToKnownColumns only fixes the NEWER-sender direction;
//      this rule closes the reverse. Additive columns must be nullable/defaulted.
//
// `SET NOT NULL` on an existing column is a different (deliberate) operation and
// is intentionally NOT matched here — only fresh ADD COLUMN.

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle");

function statements(sql: string): string[] {
  return sql
    .split(/-->\s*statement-breakpoint|;/i)
    .map((s) => s.trim())
    .filter(Boolean);
}

function unsafeColumnAddition(statement: string): boolean {
  // A single ALTER TABLE may mix several columns and table constraints.
  // Check each ADD COLUMN independently, ignoring SQL predicates in CHECKs.
  const clauses = statement.split(/,\s*(?=ADD\b|DROP\b|ALTER\b)/i);
  return clauses.some(clause => {
    const declaration = clause.replace(/\bIS\s+NOT\s+NULL\b/gi, "");
    return /\bADD COLUMN\b/i.test(declaration) &&
      /\bNOT\s+NULL\b/i.test(declaration) &&
      !/\bDEFAULT\b/i.test(clause);
  });
}

describe("migrations are additive-safe", () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));

  const offenders: string[] = [];
  for (const file of files) {
    const sql = readFileSync(resolve(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of statements(sql)) {
      if (!unsafeColumnAddition(stmt)) continue;
      offenders.push(`${file}: ${stmt.replace(/\s+/g, " ").slice(0, 140)}`);
    }
  }

  test("distinguishes column nullability from table CHECK predicates and unrelated defaults", () => {
    expect(unsafeColumnAddition("ALTER TABLE t ADD COLUMN x text, ADD CONSTRAINT valid CHECK (x IS NOT NULL)")).toBe(false);
    expect(unsafeColumnAddition("ALTER TABLE t ADD COLUMN x text CHECK (x IS NOT NULL)")).toBe(false);
    expect(unsafeColumnAddition("ALTER TABLE t ADD COLUMN x text CHECK (length(x) > 1) NOT NULL")).toBe(true);
    expect(unsafeColumnAddition("ALTER TABLE t ADD COLUMN x text NOT NULL, ADD COLUMN y text DEFAULT 'ok'")).toBe(true);
    expect(unsafeColumnAddition("ALTER TABLE t ADD COLUMN x text NOT NULL DEFAULT 'ok'")).toBe(false);
  });

  test("no ADD COLUMN ... NOT NULL without a DEFAULT", () => {
    expect(
      offenders,
      `A NOT NULL column added by a migration must carry a DEFAULT:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  // Fail loud if the migrations path stops resolving — otherwise the check above
  // passes vacuously against zero files.
  test("actually scanned the migration set", () => {
    expect(files.length).toBeGreaterThan(10);
  });
});
