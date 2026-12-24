#!/bin/sh
set -eu

# sites-enabled is a bind mount. Publish the image default only if the API has
# not already published a policy. A hard link within the mount makes that
# choice atomic even when the API is applying routes during startup.
conf=/usr/local/openresty/nginx/conf
policy="$conf/sites-enabled/_openship-real-ip.inc"
if [ ! -f "$policy" ]; then
    tmp=$(mktemp "$policy.tmp.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cat "$conf/real-ip-default.inc" > "$tmp"
    chmod 644 "$tmp"
    ln "$tmp" "$policy" || [ -f "$policy" ]
    rm -f "$tmp"
    trap - EXIT
fi

sh "$conf/setup-ipv6.sh" "$conf"

exec "$@"
