import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { sqliteArchiveCommand } from "../src/backup/common/sqlite-archive";

function pythonSupports(minor: number) {
  return spawnSync("python3", ["-I", "-S", "-c",
    `import sys, sqlite3; sys.exit(sys.version_info < (3, ${minor}))`]).status === 0;
}

// Run the real helper while a writer holds the WAL open. The reader should
// see committed rows exactly once and no part of the pending transaction.
describe.skipIf(!pythonSupports(11) || process.platform === "win32")("online SQLite backup", () => {
  const dirs: string[] = [];
  function workspace() {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-backup-"));
    dirs.push(dir);
    return dir;
  }
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  for (const codec of ["none", "gzip", "zstd"] as const) {
    it.skipIf(codec === "zstd" && !pythonSupports(14))(`round trips databases and uploads with ${codec}`, () => {
      const helper = sqliteArchiveCommand(["data.db", "logs/aux.db"], codec);
      const script = String.raw`
import io, json, sqlite3, subprocess, sys, tarfile
from pathlib import Path
root = Path.cwd()
src, dst = root / "src", root / "dst"
src.mkdir()
(src / "logs").mkdir()
(src / "uploaded.txt").write_text("hello")
(src / "sqlite3.py").write_text("raise SystemExit(7)")
writer = sqlite3.connect(src / "data.db")
writer.execute("PRAGMA journal_mode=WAL")
writer.execute("CREATE TABLE items(id INTEGER)")
writer.execute("INSERT INTO items VALUES (1)")
writer.commit()
writer.execute("INSERT INTO items VALUES (2)")
assert (src / "data.db-wal").exists()
other = sqlite3.connect(src / "logs/aux.db")
other.execute("CREATE TABLE logs(id INTEGER)")
other.close()
data = subprocess.run(json.loads(sys.argv[1]), cwd=src, check=True, stdout=subprocess.PIPE).stdout
with tarfile.open(fileobj=io.BytesIO(data)) as archive:
    names = archive.getnames()
    assert names.count("data.db") == names.count("logs/aux.db") == 1
    assert not any(n.endswith(("-shm", "-wal", "-journal")) for n in names)
    archive.extractall(dst, filter="data")
assert (dst / "uploaded.txt").read_text() == "hello"
restored = sqlite3.connect(dst / "data.db")
assert restored.execute("SELECT id FROM items").fetchall() == [(1,)]
assert restored.execute("PRAGMA quick_check").fetchone() == ("ok",)
assert sqlite3.connect(dst / "logs/aux.db").execute("SELECT * FROM logs").fetchall() == []
`;
      const run = spawnSync("python3", ["-I", "-S", "-c", script, JSON.stringify(helper)], {
        cwd: workspace(), timeout: 10_000, encoding: "utf8",
      });
      expect(run.status, run.stderr).toBe(0);
    });
  }

  it.each(["missing", "invalid", "linked"])("never falls back to a live copy for a %s database", mode => {
    const dir = workspace();
    if (mode === "linked") symlinkSync(workspace(), join(dir, "data.db"));
    if (mode === "invalid") writeFileSync(join(dir, "data.db"), "bad database");
    const [, ...args] = sqliteArchiveCommand(["data.db"], "none");
    const result = spawnSync("python3", args, { cwd: dir, timeout: 5_000 });
    expect(result.status).toBe(1);
    expect(result.stdout.length).toBe(0);
  });
});
