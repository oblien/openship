import type { PayloadCompression } from "@repo/core";

// Docker Official Image python:3.14.11-alpine3.25, multi-architecture index.
// Includes all three codecs; no package installation or network at capture time.
export const FILTERED_IMAGE =
  "python@sha256:9d944bbbe74e157fd2489f44c5217fdf29c5edde90a11f1a99626570ae0ce193";

// BusyBox tar calls lstat before applying --exclude. An excluded WAL can be
// gone by then (#2268). Filter names straight from readdir instead. Keep the
// same musl fnmatch flags and try each path-component boundary like BusyBox.
const capture = String.raw`
import ctypes, os, stat, sys, tarfile

root, codec, *patterns = sys.argv[1:]
patterns = [os.fsencode(p) for p in patterns]
fnmatch = ctypes.CDLL(None).fnmatch
FNM_PATHNAME, FNM_LEADING_DIR = 1, 8
MAX_OPEN_SCANS = 16

def excluded(path):
    name = os.fsencode(path)
    while True:
        if any(fnmatch(p, name, FNM_PATHNAME | FNM_LEADING_DIR) == 0 for p in patterns):
            return True
        if b'/' not in name:
            return False
        name = name.split(b'/', 1)[1]

def add_entry(archive, name, path):
    if excluded(path):
        return
    entry = os.lstat(name)
    if stat.S_ISREG(entry.st_mode):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            if not os.path.samestat(entry, os.fstat(fd)):
                raise ValueError('File replaced during backup: ' + path)
            info = archive.gettarinfo(fileobj=stream, arcname=path)
            archive.addfile(info, stream if info.isreg() else None)
            if entry.st_nlink == 1:
                archive.inodes.pop((entry.st_ino, entry.st_dev), None)
    else:
        info = archive.gettarinfo(name, arcname=path)
        if info is None:  # sockets, as with BusyBox tar
            return
        archive.addfile(info)
    # A write-only stream needs no member index, only the hard-link map.
    archive.members.clear()
    return entry if info.isdir() else None

def enter(name, expected, path):
    # Open one component at a time. On ascent a concurrent move can change
    # what '..' means, so verify the parent before reading any siblings.
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if not os.path.samestat(expected, os.fstat(fd)):
            raise ValueError('Directory changed during backup: ' + path)
        os.fchdir(fd)
    finally:
        os.close(fd)

def child_names(depth):
    # Stream wide directories in ordinary trees. At greater depths keep only
    # entry names, leaving descriptors free for reading the payload.
    if depth >= MAX_OPEN_SCANS:
        yield from os.listdir()
        return
    with os.scandir() as children:
        for child in children:
            yield child.name

def walk(archive, root):
    directory = add_entry(archive, root, root)
    if directory is None:
        return
    enter(root, directory, root)
    path = root
    stack = [(directory, child_names(0))]
    while stack:
        name = next(stack[-1][1], None)
        if name is None:
            stack.pop()
            if stack:
                path = path.rsplit('/', 1)[0]
                enter('..', stack[-1][0], path)
            continue
        child = path + '/' + name
        directory = add_entry(archive, name, child)
        if directory is not None:
            enter(name, directory, child)
            stack.append((directory, child_names(len(stack))))
            path = child

os.chdir('/mnt')
mode = {'none': 'w|', 'gzip': 'w|gz', 'zstd': 'w|zst'}[codec]
with tarfile.open(fileobj=sys.stdout.buffer, mode=mode, format=tarfile.GNU_FORMAT) as archive:
    walk(archive, root)
`;

export function filteredArchiveCommand(
  root: "." | "file",
  exclude: string[],
  compression: PayloadCompression,
): string[] {
  // No shell interpolation or imports from the mounted volume.
  return ["python3", "-I", "-S", "-c", capture, root, compression, ...exclude];
}
