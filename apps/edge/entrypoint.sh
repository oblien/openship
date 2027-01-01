#!/bin/sh
set -eu

conf=/usr/local/openresty/nginx/conf
# Only publish missing files on the shared mount, even during a concurrent start.
publish_default() (
    [ ! -f "$2" ] || return 0
    tmp=$(mktemp "$2.tmp.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cat "$1" > "$tmp"
    chmod 644 "$tmp"
    ln "$tmp" "$2" || [ -f "$2" ]
    rm -f "$tmp"
    trap - EXIT
)

listeners="$conf/sites-enabled/_openship-listeners.txt"
if [ "${OPENSHIP_EDGE_LISTENERS_FROM_FILE:-}" = 1 ] && [ "$#" = 3 ] &&
   [ "$1" = openresty ] && [ "$2" = -g ] && [ "$3" = "daemon off;" ] &&
   [ -f "$listeners" ] && [ ! -L "$listeners" ]; then
    set -- openship-bind "$(head -c 128 "$listeners")"
fi
if [ "${1:-}" = openship-bind ]; then
    # Only the host operator sets these values. Never read or execute shell or
    # nginx directives from the mount. An old image cannot run this subcommand.
    binding=$2
    case "$binding" in *[!0-9.:\ ]*) exit 1 ;; esac
    [ -f "$listeners" ] && [ ! -L "$listeners" ] && [ "$(head -c 128 "$listeners")" = "$binding" ] || exit 1
    # Match parseEdgeListeners even when Compose starts before the API.
    awk -v binding="$binding" '
        function port(endpoint, pair, ip, i, p) {
            if (split(endpoint, pair, ":") != 2 || split(pair[1], ip, "[.]") != 4) exit 1
            for (i = 1; i <= 4; i++)
                if (ip[i] !~ /^(0|[1-9][0-9]*)$/ || ip[i] + 0 > 255) exit 1
            p = pair[2]
            if (p !~ /^[1-9][0-9]*$/ || p + 0 > 65535 || p == 9145 || p == 49180) exit 1
            return p
        }
        NR != 1 || $0 != binding || length > 64 || $0 !~ /^[0-9.:]+ [0-9.:]+$/ || port($1) == port($2) { exit 1 }
        END { if (NR != 1) exit 1 }
    ' "$listeners"
    if [ -e "$listeners.active" ] || [ -L "$listeners.active" ]; then
        [ -f "$listeners.active" ] && [ ! -L "$listeners.active" ] && cmp -s "$listeners" "$listeners.active" || exit 1
    fi
    http=${binding% *}
    https=${binding#* }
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
    if [ ! -e "$listeners.active" ]; then
        # OpenResty writes its master PID after binding the sockets. Discard
        # stale PIDs on container restart, and keep the master as PID 1.
        pidfile="$conf/../logs/nginx.pid"
        rm -f "$pidfile"
        master=$$
        (
            trap 'kill -QUIT "$master" 2>/dev/null || true' EXIT
            attempts=0
            until [ -f "$pidfile" ] && [ "$(cat "$pidfile")" = "$master" ]; do
                kill -0 "$master" 2>/dev/null || exit 1
                attempts=$((attempts + 1))
                [ "$attempts" -lt 150 ] || exit 1
                sleep 0.1
            done
            [ ! -L "$listeners" ] && [ "$(head -c 128 "$listeners")" = "$binding" ] || exit 1
            publish_default "$listeners" "$listeners.active"
            [ ! -L "$listeners.active" ] && cmp -s "$listeners" "$listeners.active" || exit 1
            trap - EXIT
        ) &
    fi
    set -- openresty -g 'daemon off;'
elif [ -e "$listeners" ] || [ -L "$listeners" ] || [ -e "$listeners.active" ] || [ -L "$listeners.active" ]; then
    echo "Custom listeners require a matching OpenShip edge command." >&2
    exit 1
else
    sh "$conf/setup-ipv6.sh" "$conf"
fi

publish_default "$conf/real-ip-default.inc" "$conf/sites-enabled/_openship-real-ip.inc"
exec "$@"
