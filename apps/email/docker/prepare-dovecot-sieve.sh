#!/usr/bin/env bash
# Seed Dovecot's global spam-to-Junk Sieve filter onto the persistent /var/vmail
# bind mount when absent.
#
# iRedMail configures Dovecot with `sieve_before = /var/vmail/sieve/dovecot.sieve`
# and installs that script during `docker build`, but mounting /var/vmail hides
# the image layer at runtime — so Amavis-tagged spam (`X-Spam-Flag: YES`) lands
# in INBOX instead of Junk. Seeding per-file (rather than only when /var/vmail is
# empty) also self-heals existing installations on image update without ever
# overwriting operator customizations.
set -euo pipefail

source_file="${1:-/opt/openship-mail/seed/sieve/dovecot.sieve}"
target_dir="${2:-/var/vmail/sieve}"
target_file="$target_dir/dovecot.sieve"

# Preserve any existing file (including an intentionally empty opt-out file) or symlink.
if [ -e "$target_file" ] || [ -L "$target_file" ]; then
  exit 0
fi

if [ ! -r "$source_file" ] || [ ! -s "$source_file" ]; then
  echo "[openship-mail] FATAL: global Dovecot sieve seed $source_file is missing or empty" >&2
  exit 1
fi

if [ ! -d "$target_dir" ]; then
  install -d -m 0700 "$target_dir"
fi

temporary=""
trap 'if [ -n "$temporary" ]; then rm -f -- "$temporary"; fi' EXIT

temporary="$(mktemp "$target_dir/.dovecot.sieve.XXXXXX")"
if ! cat -- "$source_file" > "$temporary"; then
  echo "[openship-mail] FATAL: could not copy $source_file to $target_file" >&2
  exit 1
fi
chmod 0600 "$temporary"
mv -f -- "$temporary" "$target_file"
temporary=""

if [ "$(id -u)" -eq 0 ] && command -v getent >/dev/null 2>&1 && getent passwd vmail >/dev/null 2>&1; then
  chown vmail:vmail "$target_dir" "$target_file"
fi

echo "[openship-mail] seeded global Dovecot sieve filter at $target_file"
