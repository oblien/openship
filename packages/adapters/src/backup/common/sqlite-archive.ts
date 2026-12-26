import { validateSqlitePaths, type PayloadCompression } from "@repo/core";

// Docker Official Image python:3.14.11-alpine3.25 (multi-architecture index).
// SQLite, gzip and zstd ship in the image. Capturing never needs a network.
export const SQLITE_HELPER_IMAGE = "python@sha256:9d944bbbe74e157fd2489f44c5217fdf29c5edde90a11f1a99626570ae0ce193";

/** The source is mounted read-only at /mnt. Only the helper's scratch layer
 * holds the checked copies. Never invoke a program or module from the volume.
 * Keep regular files first so a growing database cannot shift their offsets. */
const capture = String.raw`
import contextlib, json, os, sqlite3, stat, sys, tarfile, tempfile
from pathlib import Path

paths = json.loads(sys.argv[1])
mode = {"none": "w|", "gzip": "w|gz", "zstd": "w|zst"}[sys.argv[2]]
skip = {p + ext for p in paths for ext in ("", "-wal", "-shm", "-journal")}

def require_file(info):
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("SQLite volume capture requires regular files without links")

def snapshot(name, target):
    path = Path.cwd() / name
    if path.resolve(strict=True) != path:
        raise ValueError("SQLite paths cannot traverse links")
    info = path.lstat()
    require_file(info)
    for ext in ("-wal", "-shm", "-journal"):
        sibling = Path(str(path) + ext)
        if os.path.lexists(sibling):
            require_file(sibling.lstat())
    with path.open("rb") as header:
        if header.read(16) != b"SQLite format 3\x00":
            raise ValueError("Selected file has no SQLite header")
    # immutable=1 would ignore an active WAL. If read-only access cannot
    # participate in SQLite locking, the run must fail instead.
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as source, \
         contextlib.closing(sqlite3.connect(target)) as dest:
        for conn in (source, dest):
            conn.execute("PRAGMA trusted_schema=OFF")
            conn.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
        source.backup(dest, pages=256)
        dest.execute("PRAGMA journal_mode=DELETE")
        if dest.execute("PRAGMA quick_check(1)").fetchall() != [("ok",)]:
            raise ValueError("SQLite snapshot failed quick_check")
    if not os.path.samestat(info, path.lstat()):
        raise ValueError("Database replaced during backup")
    return info

def add(archive, name, info, stream=None):
    item = tarfile.TarInfo(name)
    item.mode, item.uid, item.gid = info.st_mode & 0o777, info.st_uid, info.st_gid
    item.mtime = int(info.st_mtime)
    if stream is None:
        item.type = tarfile.DIRTYPE
    else:
        item.size = os.fstat(stream.fileno()).st_size
    archive.addfile(item, stream)

def fail(error):
    raise error

with tempfile.TemporaryDirectory() as scratch:
    copies = []
    for i, name in enumerate(paths):
        target = Path(scratch) / str(i)
        copies.append((name, target, snapshot(name, target)))
    with tarfile.open(fileobj=sys.stdout.buffer, mode=mode, format=tarfile.GNU_FORMAT) as archive:
        for base, dirs, files, fd in os.fwalk(".", onerror=fail):
            dirs.sort()
            add(archive, base, os.fstat(fd))
            for child in dirs:
                if not stat.S_ISDIR(os.stat(child, dir_fd=fd, follow_symlinks=False).st_mode):
                    raise ValueError("Linked directories are unsupported in SQLite backups")
            for child in sorted(files):
                name = os.path.join(base, child).removeprefix("./")
                if name in skip:
                    continue
                require_file(os.stat(child, dir_fd=fd, follow_symlinks=False))
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(child, flags, dir_fd=fd), "rb") as stream:
                    info = os.fstat(stream.fileno())
                    require_file(info)
                    add(archive, name, info, stream)
        for name, target, original in copies:
            with target.open("rb") as stream:
                add(archive, name, original, stream)
`;

export function sqliteArchiveCommand(paths: string[], compression: PayloadCompression): string[] {
  const invalid = validateSqlitePaths(paths);
  if (invalid) throw new Error(invalid);
  return ["python3", "-I", "-S", "-c", capture, JSON.stringify(paths), compression];
}
