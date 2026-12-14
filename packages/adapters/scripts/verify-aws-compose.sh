#!/bin/bash
# Exercise the source Compose applications on a local Docker context. This
# intentionally requires no AWS account and never publishes a registry image.
set -euo pipefail
context=${1:?Pass the name of the local Docker context to use}
root=$(cd "$(dirname "$0")/../test/fixtures/aws-compose" && pwd)
prefix="openship-compose-$$-$RANDOM"
endpoint=$(docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')
case "$endpoint" in
  unix://*) ;;
  *) echo "Use a local Docker socket for these fixtures." >&2; exit 1 ;;
esac

# Some Homebrew installations expose both plugins only as standalone commands.
# Give this run its own CLI directory without changing the user's Docker setup.
if ! docker --context "$context" buildx version >/dev/null 2>&1 &&
   command -v docker-buildx >/dev/null && command -v docker-compose >/dev/null; then
  exec python3 - "$endpoint" "$0" "$@" <<'PY'
import os, shutil, subprocess, sys, tempfile
from pathlib import Path

endpoint, script, context, *fixtures = sys.argv[1:]
with tempfile.TemporaryDirectory(prefix="openship-compose-") as config:
    os.environ["DOCKER_CONFIG"] = config
    plugins = Path(config) / "cli-plugins"
    plugins.mkdir()
    for name in ("docker-compose", "docker-buildx"):
        (plugins / name).symlink_to(shutil.which(name))
    if context != "default":
        subprocess.run(["docker", "context", "create", context, "--docker", "host=" + endpoint], check=True)
    subprocess.run(["docker", "--context", context, "buildx", "version"], check=True)
    sys.exit(subprocess.call(["bash", script, context, *fixtures]))
PY
fi

compose() {
  docker --context "$context" compose -p "$prefix-$fixture" -f "$root/$fixture/compose.yaml" "$@"
}
cleanup() {
  if [[ -n "${fixture:-}" ]]; then
    compose down --volumes --rmi local
  fi
}
trap cleanup EXIT
wait_http() {
  local endpoint=$1 pattern=$2 timeout=${3:-10} body deadline=$((SECONDS + 300))
  while ((SECONDS < deadline)); do
    if body=$(curl --fail --silent --connect-timeout 3 --max-time "$timeout" "$endpoint") &&
       [[ "$body" =~ $pattern ]]; then
      return 0
    fi
    sleep 1
  done
  compose ps --all
  echo "Timed out checking $fixture" >&2
  return 1
}

shift
if [[ $# == 0 ]]; then set -- public-worker node-data wordpress-mysql; fi
for name in "$@"; do
  case "$name" in
    public-worker|node-data|wordpress-mysql) fixture=$name ;;
    *) echo "Unknown fixture $name" >&2; exit 1 ;;
  esac
  echo "Testing $fixture"
  compose config --quiet
  compose up --build --detach
  case "$fixture" in
    public-worker)
      wait_http "http://$(compose port web 80)/" 'Welcome to nginx'
      compose exec -T worker sh -ec 'for i in 1 2 3 4 5; do
        if grep -q "Welcome to nginx" /tmp/page; then exit 0; fi
        sleep 5
      done; exit 1'
      echo "Nginx served the host and the worker over service DNS."
      ;;
    node-data)
      url="http://$(compose port api 3000)/"
      wait_http "$url" '^openship migrated [0-9]+$'
      one=$(curl -fsS --max-time 5 "$url")
      two=$(curl -fsS --max-time 5 "$url")
      [[ "$two" == "openship migrated $((${one##* } + 1))" ]]
      echo "Node read the migration and incremented Redis ($one, $two)."
      ;;
    wordpress-mysql)
      # Allow one cold PHP request to finish before asking Apache to start another.
      wait_http "http://$(compose port wordpress 80)/wp-admin/install.php?step=1&language=en_US" 'WordPress.*Installation' 120
      compose exec -T wordpress php -r '
        $db = new mysqli(getenv("WORDPRESS_DB_HOST"), getenv("WORDPRESS_DB_USER"),
                         getenv("WORDPRESS_DB_PASSWORD"), getenv("WORDPRESS_DB_NAME"));
        exit($db->query("SELECT 1")->fetch_row()[0] == 1 ? 0 : 1);'
      echo "WordPress served the installer and connected to MySQL."
      ;;
  esac
  cleanup
  fixture=""
done
