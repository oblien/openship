#!/bin/sh
set -eu

conf=/usr/local/openresty/nginx/conf
# Only publish missing files on the shared mount, even during a concurrent start.
publish_default() {
    [ ! -f "$2" ] || return 0
    tmp=$(mktemp "$2.tmp.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cat "$1" > "$tmp"
    chmod 644 "$tmp"
    ln "$tmp" "$2" || [ -f "$2" ]
    rm -f "$tmp"
    trap - EXIT
}

listeners="$conf/sites-enabled/_openship-listeners.txt"
if [ "${1:-}" = openship-bind ]; then
    # Only the host operator sets these values. Never read or execute shell or
    # nginx directives from the mount. An old image cannot run this subcommand.
    binding=$2
    [ -f "$listeners" ] && [ ! -L "$listeners" ] && [ "$(cat "$listeners")" = "$binding" ] || exit 1
    case "$binding" in *[!0-9.:\ ]*) exit 1 ;; esac
    http=${binding% *}
    https=${binding#* }
    [ "$http" != "$https" ]
    for endpoint in "$http" "$https"; do
        printf '%s\n' "$endpoint" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}:[1-9][0-9]{0,4}$'
    done
    for site in "$conf"/sites-enabled/*.conf; do
        [ -e "$site" ] || continue
        if grep -Eq '^[[:space:]]*listen[[:space:]]' "$site"; then
            echo "Explicit listen directive in $site. Configure custom listeners before adding routes." >&2
            exit 1
        else
            [ "$?" = 1 ] || exit 1
        fi
    done
    # Keep the original across restarts. Only the two baked catch-alls move.
    # A changed template must fail before nginx runs with a wildcard listener.
    original="$conf/nginx.conf.original"
    [ -f "$original" ] || cp "$conf/nginx.conf" "$original"
    awk -v http="$http" -v https="$https" '
        $0 == "        listen 80 default_server;" { print "        listen " http " default_server;"; a++; next }
        $0 == "        listen 443 ssl default_server;" { print "        listen " https " ssl default_server;"; b++; next }
        /include openship-ipv6\// { next }
        $1 == "listen" && $2 != "127.0.0.1:9145;" { exit 1 }
        { print }
        END { if (a != 1 || b != 1) exit 1 }
    ' "$original" > "$conf/nginx.conf.next"
    mv "$conf/nginx.conf.next" "$conf/nginx.conf"
    mkdir -p "$conf/openship-bind"
    printf 'listen %s;\n' "$http" > "$conf/openship-bind/http.inc"
    printf 'listen %s ssl;\n' "$https" > "$conf/openship-bind/https.inc"
    # Replacement preflight uses read-only mounts. Only startup may record
    # the active setting, and an existing record must agree on every restart.
    if [ "${3:-}" = -t ]; then exec openresty -t; fi
    publish_default "$listeners" "$listeners.active"
    [ ! -L "$listeners.active" ] && cmp -s "$listeners" "$listeners.active" || exit 1
    set -- openresty -g 'daemon off;'
elif [ -e "$listeners" ] || [ -e "$listeners.active" ]; then
    echo "Custom listeners require a matching OpenShip edge command." >&2
    exit 1
else
    sh "$conf/setup-ipv6.sh" "$conf"
fi

publish_default "$conf/real-ip-default.inc" "$conf/sites-enabled/_openship-real-ip.inc"
exec "$@"
