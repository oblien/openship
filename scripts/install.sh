#!/bin/sh
# Openship installer — https://get.openship.io
#
#   curl -fsSL https://get.openship.io | sh
#
# Installs the Openship CLI as a self-contained, sha256-verified payload that
# runs under NODE. Node is the shipped runtime: this installer prefers a system
# `node` with ML-KEM support and otherwise vendors an official Node 24 from nodejs.org into
# ~/.openship/runtime — it NEVER installs, pins, or gates the user's global
# runtime (the source of the Bun-vs-ssh2 crash class, oven-sh/bun#18546).
#
# An interactive install opens the CLI. Set OPENSHIP_NO_LAUNCH=1 to install only.
#
# Env overrides:
#   OPENSHIP_VERSION=0.5.0        pin a CLI version (default: latest release)
#   OPENSHIP_HOME=~/.openship     install root (data dir, runtime, launcher)
#   OPENSHIP_CLI_ASSET_URL=…      download the payload tarball from here instead
#                                 of GitHub (its .sha256 sidecar must sit beside
#                                 it); for testing an unpublished build
set -eu

info() { printf '\033[36m==>\033[0m %s\n' "$1"; }
err()  { printf '\033[31merror:\033[0m %s\n' "$1" >&2; }

REPO="oblien/openship"
NODE_MAJOR=24
NODE_DIST="https://nodejs.org/dist"

HOME_DIR="${OPENSHIP_HOME:-$HOME/.openship}"
CLI_DIR="$HOME_DIR/cli"
RUNTIME_DIR="$HOME_DIR/runtime"
BIN_DIR="$HOME_DIR/bin"
LAUNCHER="$BIN_DIR/openship"

# A deploy button passes a source reference only. Never eval a payload from a
# link or repository. The CLI validates it and the normal dashboard reviews it.
DEPLOY_APP=""
DEPLOY_REPO=""
DEPLOY_BRANCH=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --app|--repo|--branch)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { err "$1 requires a value"; exit 1; }
      case "$1" in
        --app) [ -z "$DEPLOY_APP" ] || { err "--app was supplied twice"; exit 1; }; DEPLOY_APP="$2" ;;
        --repo) [ -z "$DEPLOY_REPO" ] || { err "--repo was supplied twice"; exit 1; }; DEPLOY_REPO="$2" ;;
        --branch) [ -z "$DEPLOY_BRANCH" ] || { err "--branch was supplied twice"; exit 1; }; DEPLOY_BRANCH="$2" ;;
      esac
      shift 2 ;;
    *) err "Unknown argument: $1. Use --app <id> or --repo <url> [--branch <name>]."; exit 1 ;;
  esac
done
[ -z "$DEPLOY_APP" ] || [ -z "$DEPLOY_REPO" ] || { err "Choose --app or --repo, not both"; exit 1; }
[ -z "$DEPLOY_BRANCH" ] || [ -n "$DEPLOY_REPO" ] || { err "--branch requires --repo"; exit 1; }

launch_deploy() {
  if [ -n "$DEPLOY_APP" ]; then set -- launch --app "$DEPLOY_APP";
  else set -- launch --repo "$DEPLOY_REPO"; fi
  [ -z "$DEPLOY_BRANCH" ] || set -- "$@" --branch "$DEPLOY_BRANCH"
  # stdin is the downloaded script in curl|sh, not the user's terminal.
  "$LAUNCHER" "$@" < /dev/tty
}

if [ -n "$DEPLOY_APP$DEPLOY_REPO" ]; then
  ( : < /dev/tty ) 2>/dev/null || { err "Open an interactive terminal to set up this app. Nothing was installed."; exit 1; }
  # Reuse a compatible CLI. Launch itself preserves the existing installation.
  if [ -z "${OPENSHIP_VERSION:-}${OPENSHIP_CLI_ASSET_URL:-}" ] && [ -x "$LAUNCHER" ] && "$LAUNCHER" launch --help >/dev/null 2>&1; then
    launch_deploy
    exit $?
  fi
fi

command -v curl >/dev/null 2>&1 || { err "curl is required"; exit 1; }
command -v tar  >/dev/null 2>&1 || { err "tar is required"; exit 1; }

mkdir -p "$HOME_DIR"
TMP="$(mktemp -d "$HOME_DIR/.install.XXXXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# sha256 of a file, using whichever tool the box ships.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}';
  else err "need sha256sum or shasum to verify downloads"; exit 1; fi
}

# ── 1. Resolve the release tag ──────────────────────────────────────────────
if [ -n "${OPENSHIP_VERSION:-}" ]; then
  case "$OPENSHIP_VERSION" in v*) TAG="$OPENSHIP_VERSION" ;; *) TAG="v$OPENSHIP_VERSION" ;; esac
else
  info "Resolving the latest release…"
  TAG="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" \
    | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n1 \
    | sed -E 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/')"
  [ -n "$TAG" ] || { err "could not resolve the latest release tag from GitHub"; exit 1; }
fi

# ── 2. Download + verify + extract the payload → cli/<tag> ──────────────────
case "$TAG" in *[!a-zA-Z0-9.-]*) err "Invalid CLI version"; exit 1 ;; esac
printf '%s\n' "$TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$' || { err "Invalid CLI version"; exit 1; }
ASSET="openship-cli-${TAG}.tar.gz"
if [ -n "${OPENSHIP_CLI_ASSET_URL:-}" ]; then
  ASSET_URL="$OPENSHIP_CLI_ASSET_URL"
else
  ASSET_URL="https://github.com/${REPO}/releases/download/${TAG}/${ASSET}"
fi

info "Downloading the Openship CLI (${TAG})…"
curl -fSL "$ASSET_URL" -o "$TMP/$ASSET"
# Fail-closed: no sidecar → refuse to install an unverified payload.
EXPECT="$(curl -fsSL "${ASSET_URL}.sha256" 2>/dev/null | awk '{print $1}' | head -n1)"
[ -n "$EXPECT" ] || { err "no .sha256 sidecar for ${ASSET} — refusing an unverified install"; exit 1; }
ACTUAL="$(sha256_of "$TMP/$ASSET")"
[ "$EXPECT" = "$ACTUAL" ] || { err "payload checksum mismatch (expected ${EXPECT}, got ${ACTUAL})"; exit 1; }

# Keep the running payload intact even on a same-version reinstall.
TARGET="$TMP/payload"
mkdir "$TARGET"
tar -xzf "$TMP/$ASSET" -C "$TARGET"
[ -f "$TARGET/dist/index.js" ] || { err "payload extracted but dist/index.js is missing (bad tarball)"; exit 1; }
: > "$TARGET/.extracted"

# ── 3. Resolve Node: compatible system Node, else vendor from nodejs.org ───────
NODE_SOURCE=system
NODE_ID=system
NODE_BIN=node
if command -v node >/dev/null 2>&1 \
  && node -e 'process.exit(typeof require("node:crypto").encapsulate === "function" ? 0 : 1)' 2>/dev/null; then
  info "Using system Node $(node --version)."
else
  NODE_SOURCE=vendored
  case "$(uname -s)" in
    Linux)  NODE_OS=linux ;;
    Darwin) NODE_OS=darwin ;;
    *) err "no compatible system Node and no vendored build for $(uname -s) — install Node 24.7+ and re-run"; exit 1 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64)  NODE_ARCH=x64 ;;
    arm64|aarch64) NODE_ARCH=arm64 ;;
    *) err "unsupported CPU arch for vendored Node: $(uname -m) — install Node 24.7+ and re-run"; exit 1 ;;
  esac

  info "No compatible system Node — fetching an official Node ${NODE_MAJOR} from nodejs.org…"
  NODE_VER="$(curl -fsSL "${NODE_DIST}/index.json" 2>/dev/null \
    | grep -oE "\"v${NODE_MAJOR}\.[0-9]+\.[0-9]+\"" | head -n1 | tr -d '"')"
  [ -n "$NODE_VER" ] || { err "could not resolve a Node ${NODE_MAJOR}.x version from nodejs.org"; exit 1; }

  NODE_NAME="node-${NODE_VER}-${NODE_OS}-${NODE_ARCH}.tar.gz"
  curl -fSL "${NODE_DIST}/${NODE_VER}/${NODE_NAME}" -o "$TMP/$NODE_NAME"
  NODE_EXPECT="$(curl -fsSL "${NODE_DIST}/${NODE_VER}/SHASUMS256.txt" 2>/dev/null \
    | grep "  ${NODE_NAME}\$" | awk '{print $1}')"
  [ -n "$NODE_EXPECT" ] || { err "no checksum for ${NODE_NAME} in SHASUMS256.txt"; exit 1; }
  NODE_ACTUAL="$(sha256_of "$TMP/$NODE_NAME")"
  [ "$NODE_EXPECT" = "$NODE_ACTUAL" ] || { err "Node download checksum mismatch"; exit 1; }

  mkdir -p "$RUNTIME_DIR"
  NODE_ID="node-${NODE_VER}-${NODE_OS}-${NODE_ARCH}"
  tar -xzf "$TMP/$NODE_NAME" -C "$TMP"
  if [ ! -d "$RUNTIME_DIR/$NODE_ID" ]; then mv "$TMP/$NODE_ID" "$RUNTIME_DIR/$NODE_ID"; fi
  NODE_BIN="$RUNTIME_DIR/$NODE_ID/bin/node"
  "$NODE_BIN" -e 'process.exit(typeof require("node:crypto").encapsulate === "function" ? 0 : 1)' || { err "Downloaded Node failed its runtime check"; exit 1; }
fi

# ── 4. Test the complete release before switching the stable launcher ───────
printf '%s\n' "$NODE_ID" > "$TARGET/.runtime"
RUN_VERSION="$("$NODE_BIN" "$TARGET/dist/index.js" --version)"
[ "v$RUN_VERSION" = "$TAG" ] || { err "CLI version check failed for $TAG"; exit 1; }

mkdir -p "$BIN_DIR" "$CLI_DIR"
cat > "$TMP/launcher" <<'LAUNCHER_EOF'
#!/bin/sh
# Managed by OpenShip. Resolve current once so an update cannot mix two releases.
SELF="$0"
while [ -L "$SELF" ]; do
  _t="$(readlink "$SELF")"
  case "$_t" in /*) SELF="$_t" ;; *) SELF="$(dirname "$SELF")/$_t" ;; esac
done
HOME_DIR="$(cd "$(dirname "$SELF")/.." && pwd -P)" || exit 1
RELEASE="$(cd "$HOME_DIR/cli/current" && pwd -P)" || exit 1
if [ -f "$RELEASE/.runtime" ]; then
  IFS= read -r RUNTIME < "$RELEASE/.runtime" || exit 1
  if [ "$RUNTIME" = system ]; then NODE=node; else NODE="$HOME_DIR/runtime/$RUNTIME/bin/node"; fi
elif [ -x "$HOME_DIR/runtime/current/bin/node" ]; then
  # Pre-migration payloads have no binding. Allow their updater to finish.
  NODE="$HOME_DIR/runtime/current/bin/node"
else
  NODE=node
fi
exec "$NODE" "$RELEASE/dist/index.js" "$@"
LAUNCHER_EOF
chmod +x "$TMP/launcher"

# ── 5. rename(2) replaces the link itself, including on macOS where mv
# would otherwise follow a directory symlink. Keep the previous release.
"$NODE_BIN" -e '
  const fs = require("node:fs");
  const { join, basename } = require("node:path");
  const [tmp, home, tag, launcher, runtime, nodeId] = process.argv.slice(1);
  const cli = join(home, "cli");
  const lock = join(cli, ".update.pid");
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid update lock: " + lock);
    try { process.kill(pid, 0); throw new Error("An OpenShip update is already running."); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  process.on("exit", () => fs.rmSync(lock, { force: true }));
  const current = join(cli, "current");
  const previous = fs.existsSync(current) && basename(fs.realpathSync(current));
  const release = fs.existsSync(join(cli, tag)) ? tag + "-" + basename(tmp) : tag;
  fs.writeFileSync(join(tmp, "marker"), JSON.stringify({ method: "tarball", tag, launcher, runtime }) + "\n");
  fs.renameSync(join(tmp, "payload"), join(cli, release));
  fs.symlinkSync(release, join(tmp, "current"));
  // A pinned legacy updater may still need this alias. Leave an existing alias untouched.
  if (runtime === "vendored" && !fs.existsSync(join(home, "runtime/current"))) {
    fs.symlinkSync(nodeId, join(tmp, "legacy-node"));
    fs.renameSync(join(tmp, "legacy-node"), join(home, "runtime/current"));
  }
  fs.renameSync(join(tmp, "launcher"), launcher);
  fs.renameSync(join(tmp, "current"), current);
  fs.renameSync(join(tmp, "marker"), join(home, "cli-install.json"));
  for (const entry of fs.readdirSync(cli, { withFileTypes: true })) {
    if (entry.isDirectory() && /^v\d/.test(entry.name) && entry.name !== previous &&
        entry.name !== release && fs.existsSync(join(cli, entry.name, ".extracted"))) {
      fs.rmSync(join(cli, entry.name), { recursive: true, force: true });
    }
  }
' "$TMP" "$HOME_DIR" "$TAG" "$LAUNCHER" "$NODE_SOURCE" "$NODE_ID"

# ── 6. Migrate off any previous Bun-global install (never touch the user's Bun) ─
if command -v bun >/dev/null 2>&1; then
  bun remove -g openship >/dev/null 2>&1 || true
fi
rm -f "$HOME/.bun/bin/openship" 2>/dev/null || true

# ── 7. Put `openship` on PATH ───────────────────────────────────────────────
LINKED=""
for d in "/usr/local/bin" "$HOME/.local/bin"; do
  if [ -d "$d" ] && [ -w "$d" ]; then
    ln -sf "$LAUNCHER" "$d/openship" && { LINKED="$d/openship"; break; }
  fi
done
if [ -z "$LINKED" ] && mkdir -p "$HOME/.local/bin" 2>/dev/null && [ -w "$HOME/.local/bin" ]; then
  ln -sf "$LAUNCHER" "$HOME/.local/bin/openship" && LINKED="$HOME/.local/bin/openship"
fi

# A leftover launcher earlier on PATH (e.g. ~/.bun/bin) would shadow ours.
RESOLVED="$(command -v openship 2>/dev/null || true)"
if [ -n "$RESOLVED" ] && [ "$RESOLVED" != "$LAUNCHER" ] && [ "$RESOLVED" != "$LINKED" ]; then
  info "Note: another 'openship' is earlier on PATH ($RESOLVED). Remove it, or put $BIN_DIR first."
fi

# ── 8. Docker-group advisory (the CLI installs Docker itself when a deploy needs it) ─
if [ "$(uname -s)" = "Linux" ] \
  && command -v docker >/dev/null 2>&1 \
  && ! docker info >/dev/null 2>&1 \
  && [ "$(id -u)" -ne 0 ] \
  && ! id -nG | tr ' ' '\n' | grep -qx docker; then
  info "Docker is installed but your user can't reach the daemon."
  info "Fix: sudo usermod -aG docker $(id -un) — then log out and back in (or: newgrp docker)."
fi

# ── 9. Open the CLI on the caller's terminal, never the download pipe. ────
printf '\n\033[32m✔\033[0m Openship installed (%s, running under %s Node).\n' "$TAG" "$NODE_SOURCE"
if [ -z "$LINKED" ]; then
  cat <<EOF

'openship' isn't on your PATH yet. Add its bin dir:
  export PATH="${BIN_DIR}:\$PATH"
EOF
fi

if [ -n "$DEPLOY_APP$DEPLOY_REPO" ]; then
  "$LAUNCHER" launch --help >/dev/null 2>&1 || { err "This CLI release does not support deploy links yet. Update the CLI when support is released."; exit 1; }
  launch_deploy
elif [ "${OPENSHIP_NO_LAUNCH:-}" != 1 ] && [ -z "${CI:-}" ] && [ -t 1 ] && ( : < /dev/tty ) 2>/dev/null; then
  "$LAUNCHER" < /dev/tty
else
  printf '\n  Run openship to get started, or openship --help for all commands.\n'
fi
