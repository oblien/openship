#!/usr/bin/env python3
"""Seed the global spam filter hidden by the persistent /var/vmail mount."""

import os
from pathlib import Path
import secrets
import sys

RULE = "dovecot.sieve"


def publish(directory, content):
    temporary = f".{RULE}.{secrets.token_hex(8)}"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(content)
        # A concurrent boot or an operator may have created the rule since lstat.
        # Linking the finished file makes it visible atomically without replacing it.
        try:
            os.link(temporary, RULE, src_dir_fd=directory, dst_dir_fd=directory)
        except FileExistsError:
            return
        print("[openship-mail] seeded global Dovecot sieve filter")
    finally:
        os.unlink(temporary, dir_fd=directory)


def seed(source, target):
    target.mkdir(mode=0o700, exist_ok=True)
    # Pin the real directory for the entire operation, even if the path changes.
    directory = os.open(target, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        try:
            os.lstat(RULE, dir_fd=directory)
        except FileNotFoundError:
            pass
        else:
            return  # Preserve custom rules, empty opt-outs and even dangling symlinks.
        if not source.is_file() or not (content := source.read_bytes()):
            raise ValueError(f"seed {source} is missing or empty")
        publish(directory, content)
    finally:
        os.close(directory)


if __name__ == "__main__":
    source = Path(sys.argv[1] if len(sys.argv) > 1 else "/opt/openship-mail/seed/sieve/dovecot.sieve")
    target = Path(sys.argv[2] if len(sys.argv) > 2 else "/var/vmail/sieve")
    try:
        seed(source, target)
    except (OSError, ValueError) as error:
        sys.exit(f"[openship-mail] could not seed global Dovecot sieve filter: {error}")
