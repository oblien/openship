import type { PayloadCompression } from "@repo/core";
import { safeDumpCommand } from "./dump-pipeline";

// BusyBox tar stats every child before applying --exclude (#2268). Let Alpine's
// shell expand names first, prune matches, then give tar an explicit list.
// Compare components from the leaf up so '*' cannot cross '/' and a leading
// './' stays anchored. Policy values come from argv, never from shell source.
const selectMembers = `
set -e
cd /mnt
excluded() {
    local path="$1" name pattern part
    shift
    for pattern do
        name=$path
        while :; do
            part=\${pattern##*/}
            case "\${name##*/}" in $part) ;; *) break ;; esac
            case "$pattern" in */*) ;; *) return 0 ;; esac
            case "$name" in */*) ;; *) break ;; esac
            pattern=\${pattern%/*}
            name=\${name%/*}
        done
    done
    return 1
}
# A list entry can have a parent which is replaced with a symlink while
# the archive streams. Reject such a capture even when tar returns success.
check_directories() {
    local dir
    while IFS= read -r -d '' dir; do
        if [ -L "$dir" ] || [ ! -d "$dir" ]; then
            echo "Directory changed during backup: $dir" >&2
            return 1
        fi
    done </tmp/directories
}
list_error() { echo "Cannot write backup file list" >&2; exit 1; }
visit() {
    local path="$1" child
    shift
    # BusyBox -T is line-delimited. Send names containing newlines as separate
    # arguments after -- instead of splitting them into unrelated paths.
    case "$path" in
        *'\n'*) printf '%s\\0' "$path" >&3 ;;
        *) printf '%s\\n' "$path" ;;
    esac || list_error
    if [ ! -L "$path" ] && [ -d "$path" ]; then
        printf '%s\\0' "$path" >&5 || list_error
        if [ ! -r "$path" ] || [ ! -x "$path" ]; then
            echo "Cannot read directory: $path" >&2
            exit 1
        fi
        for child in "$path"/* "$path"/.[!.]* "$path"/..?*; do
            excluded "$child" "$@" && continue
            # An unmatched glob expands to its own spelling in ash.
            case "$child" in
                "$path/*"|"$path/.[!.]*"|"$path/..?*")
                    [ -e "$child" ] || [ -L "$child" ] || continue ;;
            esac
            visit "$child" "$@"
        done
    fi
}
if excluded "$@"; then
    # BusyBox rejects an empty -T list. Let tar emit the empty archive.
    : >/tmp/directories
    set -- --exclude='*' "$1"
else
    visit "$@" >/tmp/members 3>/tmp/multiline 5>/tmp/directories
    check_directories
    set -- -T /tmp/members --
    while IFS= read -r -d '' path; do set -- "$@" "$path"; done </tmp/multiline
fi
`;

/** Use the same tar writer and checked compression pipeline for every volume. */
export function volumeArchiveCommand(
  root: "." | "file",
  exclude: string[] | undefined,
  compression: PayloadCompression,
): string[] {
  const filtered = !!exclude?.length;
  const zstd = compression === "zstd";
  const prelude = [
    zstd && "apk add --no-cache zstd >/dev/null || exit 1",
    filtered && selectMembers,
  ]
    .filter(Boolean)
    .join("\n");
  const command = safeDumpCommand(
    `tar -c${compression === "gzip" ? "z" : ""} -C /mnt ${filtered ? '--no-recursion "$@" && check_directories' : root}`,
    zstd ? "zstd" : "none",
    prelude,
  );
  return filtered ? [...command, "volume-backup", root, ...exclude] : command;
}
